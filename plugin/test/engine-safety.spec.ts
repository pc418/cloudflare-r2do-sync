import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";
import { conflictPath } from "../src/merge";
import { FileChangedError, SyncEngine, type SyncEngineOptions } from "../src/sync";
import { FakeServer, FakeStore, FakeVault } from "./fakes";

const now = 1_754_000_000_000;
let server: FakeServer;
let disk: FakeVault;
let store: FakeStore;
let peer: FakeVault;
let other: SyncEngine;

function device(options: Partial<SyncEngineOptions> = {}) {
  return new SyncEngine({
    vault: disk, api: server, store, deviceName: "phone", maxBlobBytes: 1024,
    now: () => now, protectPercent: 100, ...options,
  });
}

function head() {
  const m = server.manifests.get(server.head!)!;
  if (m.v !== 1) throw new Error("expected plaintext");
  return m.files;
}

beforeEach(() => {
  server = new FakeServer();
  disk = new FakeVault();
  store = new FakeStore();
  peer = new FakeVault();
  other = device({ vault: peer, store: new FakeStore(), deviceName: "peer" });
});

async function paired(text = "base") {
  peer.set("p.md", text);
  await other.sync();
  await device().sync();
}

describe("pull destinations", () => {
  it.each(["existing", "absent"])("replans when a download races a save (%s)", async (initial) => {
    if (initial === "existing") await paired();
    peer.set("p.md", "peer");
    await other.sync();
    server.beforeGetBlob = () => {
      server.beforeGetBlob = null;
      disk.set("p.md", "local");
    };
    await device().sync();
    expect([...disk.files.keys()].map(p => disk.text(p)).join(" ")).toContain("local");
    await other.sync();
    expect([...peer.files.keys()].map(p => peer.text(p)).join(" ")).toContain("local");
  });

  it("preserves an arrival at the destination of a remote move", async () => {
    await paired();
    peer.rename("p.md", "moved.md");
    await other.sync();
    server.beforeGetBlob = () => {
      server.beforeGetBlob = null;
      disk.set("moved.md", "independent");
    };
    await device().sync();
    await other.sync();
    for (const vault of [disk, peer]) {
      const text = [...vault.files.keys()].map(path => vault.text(path)).join(" ");
      expect(text).toContain("independent");
      expect(text).toContain("base");
    }
  });

  it("replans a deletion after the user saves during approval", async () => {
    await paired();
    peer.delete("p.md");
    await other.sync();
    await device({ protectPercent: 1, decideMassChange: async () => {
      disk.set("p.md", "late");
      return "apply-remote";
    } }).sync();
    expect(disk.text("p.md")).toBe("late");
    await other.sync();
    expect(peer.text("p.md")).toBe("late");
  });

  it("replans a clean merge when its local input changes during the ancestor fetch", async () => {
    await paired("a\nb\nc\n");
    const hash = head()["p.md"].h;
    peer.set("p.md", "A\nb\nc\n");
    await other.sync();
    disk.set("p.md", "a\nb\nC\n");
    server.beforeGetBlob = h => {
      if (h === hash) disk.set("p.md", "a\nb\nlate\n");
    };
    await device().sync();
    expect(disk.text("p.md")).toBe("A\nb\nlate\n");
  });

  it.each(["forcePull", "restoreAll"] as const)("%s refuses a save during download", async method => {
    await paired();
    peer.set("p.md", "new");
    await other.sync();
    server.beforeGetBlob = () => disk.set("p.md", "late");
    await expect(device()[method](server.head!)).rejects.toBeInstanceOf(FileChangedError);
    expect(disk.text("p.md")).toBe("late");
  });

  it.each(["forcePull", "restoreAll"] as const)("%s leaves skipped writes and removals alone", async method => {
    await paired();
    disk.set("p.md", "too large");
    disk.set("q.md", "too large");
    const engine = device({ maxBlobBytes: 4 });
    expect(await engine[method](server.head!)).toMatchObject({ written: 0, removed: 0 });
    expect(disk.text("p.md")).toBe("too large");
    expect(disk.text("q.md")).toBe("too large");
    expect(await engine.forcePullSummary()).toMatchObject({ write: 0, remove: [], park: [] });
  });

  it.each(["ordinary", "force"])("reserves incoming conflict filenames before %s writes", async mode => {
    peer.set("p", "base");
    await other.sync();
    await device().sync();
    disk.set("p", "ours");
    const candidate = conflictPath("p", mode === "force" ? "phone" : "peer", now);
    peer.set("p", "theirs");
    peer.set(candidate, "unrelated");
    await other.sync();
    const engine = device({ lanes: 1 });
    const [copy] = mode === "force" ? (await engine.forcePull()).parked : (await engine.sync()).conflicts;
    expect(copy).not.toBe(candidate);
    expect(disk.text(copy)).toBe(mode === "force" ? "ours" : "theirs");
    expect(disk.text(candidate)).toBe("unrelated");
  });

  it("propagates an unavailable ancestor rather than spending overwrite consent", async () => {
    await paired("a\nb\nc\n");
    const hash = head()["p.md"].h;
    disk.set("p.md", "a\nb\nC\n");
    peer.set("p.md", "A\nb\nc\n", now + 1);
    await other.sync();
    const unavailable = new ApiError("unavailable", 503, "unavailable");
    server.beforeGetBlob = h => { if (h === hash) throw unavailable; };
    await expect(device({ conflictMode: "newest" }).sync()).rejects.toBe(unavailable);
    expect(disk.text("p.md")).toBe("a\nb\nC\n");
    server.beforeGetBlob = null;
    await device().sync();
    expect(disk.text("p.md")).toBe("A\nb\nC\n");
  });
});

describe("remote-only entries", () => {
  it.each(["push-only", "push-conflict", "oversized"])(
    "keeps unrelated edits incremental with a persistent %s entry", async kind => {
      peer.set("p.bin", "remote");
      await other.sync();
      const remote = head()["p.bin"];
      disk.set("quiet.md", "unchanged");
      if (kind === "push-conflict") disk.set("p.bin", "local");
      if (kind === "oversized") disk.set("p.bin", "x".repeat(1025));
      const engine = device({ mode: kind === "oversized" ? "two-way" : "push-only" });
      const first = await engine.sync();
      const carried = kind === "push-conflict" ? first.conflicts[0] : "p.bin";
      expect(head()[carried]).toEqual(remote);

      for (const edit of ["one", "two"]) {
        disk.reads.length = 0;
        disk.set("active.md", edit);
        engine.markDirty(["active.md"]);
        expect((await engine.sync()).status).toBe("committed");
        expect(head()[carried]).toEqual(remote);
        expect(server.blobs.get(head()["active.md"].h)).toEqual(new TextEncoder().encode(edit));
        expect(disk.reads).not.toContain("quiet.md");
      }

      if (kind === "oversized") {
        disk.set("p.bin", "local");
        engine.markDirty(["p.bin"]);
        const result = await engine.sync();
        expect(result.conflicts).toHaveLength(1);
        expect([disk.text("p.bin"), disk.text(result.conflicts[0])].sort()).toEqual(["local", "remote"]);
      } else {
        await device().sync();
        expect(disk.text(carried)).toBe("remote");
      }
    }
  );

  it("preserves a snapshot-only case collision across a failed commit and restart", async () => {
    peer.set("note.md", "remote");
    await other.sync();
    const parent = head();
    disk.set("Note.md", "outside policy");
    const limited = { onlyPaths: ["note.md"] };
    server.failNextCommitWith = new Error("offline");
    await expect(device(limited).sync()).rejects.toThrow("offline");
    expect(store.state?.files).toEqual(parent);

    const retry = await device(limited).sync();
    expect(Object.values(head())).toContainEqual(parent["note.md"]);
    expect(retry.conflicts).toHaveLength(1);
    expect(head()[retry.conflicts[0]]).toEqual(parent["note.md"]);
    expect(disk.text("Note.md")).toBe("outside policy");
    expect(disk.writes).toEqual([]);
    await other.sync();
    expect(peer.text(retry.conflicts[0])).toBe("remote");
  });

  it.each(["unchanged", "advanced", "legacy", "push-only"])("never publishes a deletion for a path not downloaded (%s)", async kind => {
    peer.set("archive/a.md", "remote");
    await other.sync();
    const limited = kind === "push-only" ? { mode: "push-only" as const } : { onlyPaths: ["daily/**"] };
    await device(limited).sync();
    expect(disk.files.size).toBe(0);
    if (kind === "advanced") {
      peer.set("daily/new.md", "new");
      await other.sync();
    }
    if (kind === "legacy") store.state = { lastSyncedHead: server.head, files: head() };
    if (kind === "push-only") {
      await device(limited).sync();
      expect(head()["archive/a.md"]).toBeDefined();
    }
    expect((await device().preview()).push).toEqual([]);
    await device().sync();
    expect(disk.text("archive/a.md")).toBe("remote");
    await other.sync();
    expect(peer.text("archive/a.md")).toBe("remote");
  });

  it("reconciles a previously skipped local version instead of replacing the parent's", async () => {
    peer.set("p.bin", "peer");
    disk.set("p.bin", "local");
    await other.sync();
    await device({ maxBlobBytes: 3 }).sync();
    const engine = device();
    disk.set("journal.md", "event");
    engine.markDirty(["journal.md"]);
    const pass = await engine.sync();
    expect(pass.conflicts).toHaveLength(1);
    expect([disk.text("p.bin"), disk.text(pass.conflicts[0])].sort()).toEqual(["local", "peer"]);
  });

  it.each(["rescan", "CAS"])("recomputes push-only parking after a %s", async reason => {
    await paired();
    peer.set("p.md", "theirs");
    await other.sync();
    const remote = head()["p.md"];
    disk.set("p.md", "ours");
    disk.set("upload.md", "initial");
    if (reason === "rescan") {
      const check = server.checkBlobs.bind(server);
      vi.spyOn(server, "checkBlobs").mockImplementationOnce(async hashes => {
        disk.set("upload.md", "changed");
        return check(hashes);
      });
    } else {
      const commit = server.commit.bind(server);
      vi.spyOn(server, "commit").mockImplementationOnce(async (...args) => {
        peer.set("peer.md", "unrelated");
        await other.sync();
        return commit(...args);
      });
    }
    const pass = await device({ mode: "push-only" }).sync();
    expect(pass.conflicts).toHaveLength(1);
    expect(head()[pass.conflicts[0]]).toEqual(remote);
    if (reason === "rescan") expect(server.blobs.get(head()["upload.md"].h)).toEqual(new TextEncoder().encode("changed"));
    await device().sync();
    expect(disk.text(pass.conflicts[0])).toBe("theirs");
  });

  it("refuses a file above a carried child before publication", async () => {
    peer.set("Projects/a.md", "child");
    await other.sync();
    const parent = server.head;
    disk.set("projects", "file");
    await expect(device({ excludes: ["Projects/**"] }).sync()).rejects.toThrow(/folder/);
    expect(server.head).toBe(parent);
  });

  it("does not ask an indexed parent to repair a missing inherited blob", async () => {
    await paired();
    const hash = head()["p.md"].h;
    server.blobs.delete(hash);
    server.uploads.length = 0;
    disk.set("another.md", "different");
    await device().sync();
    expect(server.uploads).not.toContain(hash);
    expect(server.blobs.has(hash)).toBe(false);
  });
});

describe("absorption", () => {
  it.each(["write", "delete"])("does not undo a later restore after a failed commit (%s)", async action => {
    await paired();
    if (action === "write") peer.set("p.md", "obsolete");
    else peer.delete("p.md");
    await other.sync();
    disk.set("extra.md", "local");
    server.failNextCommitWith = new Error("offline");
    await expect(device().sync()).rejects.toThrow("offline");
    peer.set("p.md", "base");
    await other.sync();
    await device().sync();
    expect(disk.text("p.md")).toBe("base");
    await other.sync();
    expect(peer.text("p.md")).toBe("base");
  });

  it.each(["commit", "prune", "force"])("does not replay a pulled move after %s", async interruption => {
    peer.set("D/X", "bytes");
    await other.sync();
    await device().sync();
    peer.rename("D/X", "Y");
    await other.sync();
    if (interruption === "force") await device().forcePull();
    else {
      disk.set("upload.md", "local");
      const failure = new Error("interrupted");
      if (interruption === "prune") vi.spyOn(disk, "removeFolderIfEmpty").mockRejectedValueOnce(failure);
      else server.failNextCommitWith = failure;
      await expect(device().sync()).rejects.toBe(failure);
    }
    disk.rename("Y", "Z");
    await device().sync();
    expect(head().Y).toBeUndefined();
    expect(disk.files.has("Y")).toBe(false);
    expect(disk.text("Z")).toBe("bytes");
  });

  it("does not multiply a conflict after publication fails", async () => {
    await paired();
    disk.set("p.md", "ours");
    peer.set("p.md", "theirs");
    await other.sync();
    server.failNextCommitWith = new Error("offline");
    await expect(device().sync()).rejects.toThrow("offline");
    const names = [...disk.files.keys()];
    expect(names).toHaveLength(2);
    await device().sync();
    expect([...disk.files.keys()]).toEqual(names);
  });

  it("recovers landed work but not the unfinished download after termination", async () => {
    await paired();
    peer.set("p.md", "obsolete");
    peer.set("waiting.md", "must survive");
    await other.sync();
    const waiting = head()["waiting.md"].h;
    const killed = new FakeStore();
    server.beforeGetBlob = h => {
      if (h === waiting) {
        killed.state = structuredClone(store.state);
        throw new Error("killed");
      }
    };
    await expect(device({ lanes: 1 }).sync()).rejects.toThrow("killed");
    expect(disk.text("p.md")).toBe("obsolete");
    server.beforeGetBlob = null;
    peer.set("p.md", "base");
    await other.sync();
    await device({ store: killed }).sync();
    expect(disk.text("p.md")).toBe("base");
    expect(disk.text("waiting.md")).toBe("must survive");
  });

  it("does not start a pull it cannot journal", async () => {
    await paired();
    peer.rename("p.md", "moved.md");
    await other.sync();
    vi.spyOn(store, "save").mockRejectedValueOnce(new Error("no space"));
    await expect(device().sync()).rejects.toThrow("no space");
    expect([...disk.files.keys()]).toEqual(["p.md"]);
    await device().sync();
    expect([...disk.files.keys()]).toEqual(["moved.md"]);
  });

  it.each(["force", "ordinary"])("reuses a verified local backup after an interrupted %s pull", async mode => {
    peer.set("p.bin", "base");
    await other.sync();
    await device().sync();
    disk.set("p.bin", "ours");
    peer.set("p.bin", "theirs", now + 100);
    await other.sync();
    const write = disk.write.bind(disk);
    const spy = vi.spyOn(disk, "write").mockImplementation(async (path, bytes, check) => {
      if (path === "p.bin") throw new Error("interrupted");
      await write(path, bytes, check);
    });
    const run = () => mode === "force" ? device().forcePull() : device().sync();
    await expect(run()).rejects.toThrow("interrupted");
    spy.mockRestore();
    const names = [...disk.files.keys()];
    expect(names).toHaveLength(2);
    await run();
    expect([...disk.files.keys()]).toEqual(names);
    expect(disk.text(names[1])).toBe("ours");
    expect(disk.text("p.bin")).toBe("theirs");
  });

  it("keeps single-file restores out of an in-flight pass", async () => {
    await paired();
    const engine = device();
    const pass = engine.sync();
    await expect(engine.restoreFile(server.head!, "p.md")).rejects.toThrow(/already running/);
    await pass;
  });

  it("asks before adopting or refilling an unexpectedly empty remote", async () => {
    await paired();
    const previous = server.head;
    server.head = null;
    expect((await device().preview()).continuity).toMatchObject({
      head: null, lastHead: previous, walked: 0, reason: "empty",
    });
    expect((await device().sync()).status).toBe("needs-continuity");
    disk.set("extra.md", "edit");
    expect((await device().sync()).status).toBe("needs-continuity");
    expect(server.head).toBeNull();
    expect(store.state?.lastSyncedHead).toBe(previous);
    await device({ decideContinuity: async () => "continue" }).sync();
    expect(Object.keys(head()).sort()).toEqual(["extra.md", "p.md"]);
  });
});

describe("legacy tracking evidence", () => {
  it.each(["missing", "different", "advanced"])(
    "treats a matching size without a recorded hash as held (%s)", async kind => {
      peer.set("a.bin", "remote");
      await other.sync();
      const { size, mtime } = head()["a.bin"];
      store.state = {
        lastSyncedHead: server.head, files: head(),
        inventory: { "a.bin": { path: "a.bin", size, mtime } },
      };
      if (kind === "different") disk.set("a.bin", "unseen");
      if (kind === "advanced") {
        peer.set("b.md", "other");
        await other.sync();
      }
      const engine = device();
      expect((await engine.preview()).push).toEqual([
        { path: "a.bin", action: kind === "different" ? "update" : "delete" },
      ]);
      expect((await engine.sync()).conflicts).toEqual([]);
      if (kind === "different") {
        expect(server.blobs.get(head()["a.bin"].h)).toEqual(new TextEncoder().encode("unseen"));
      } else {
        expect(head()["a.bin"]).toBeUndefined();
      }
    }
  );

  it.each(["missing", "different", "advanced", "verified", "mismatched hash", "wrong size"])(
    "reconciles a legacy inventory with %s bytes", async kind => {
      peer.set("a.bin", "remote");
      await other.sync();
      const entry = head()["a.bin"];
      const listed = {
        path: "a.bin", mtime: entry.mtime, size: kind === "wrong size" ? 7 : entry.size,
        h: kind === "verified" || kind === "wrong size" ? entry.h :
          kind === "mismatched hash" ? "0".repeat(64) : undefined,
      };
      // A missing listing is different from a listed file without a digest:
      // the released inventory only recorded path, size and mtime.
      store.state = {
        lastSyncedHead: server.head, files: head(),
        inventory: ["missing", "different", "advanced"].includes(kind) ? {} : { "a.bin": listed },
      };
      if (kind === "different") disk.set("a.bin", "unseen");
      if (kind === "advanced") {
        peer.set("b.md", "other");
        await other.sync();
      }
      const engine = device();
      const preview = await engine.preview();
      const pass = await engine.sync();
      if (kind === "verified") {
        expect(head()["a.bin"]).toBeUndefined();
        expect(preview.push).toEqual([{ path: "a.bin", action: "delete" }]);
      } else if (kind === "different") {
        expect(pass.conflicts).toHaveLength(1);
        expect([disk.text("a.bin"), disk.text(pass.conflicts[0])].sort()).toEqual(["remote", "unseen"]);
      } else {
        expect(head()["a.bin"]).toEqual(entry);
        expect(disk.text("a.bin")).toBe("remote");
        expect(preview.push).toEqual([]);
      }
    }
  );
});

it("carries a pair when only its disk spelling is excluded, including across reload", async () => {
  peer.set("Images/a.bin", "remote");
  disk.set("images/a.bin", "remote");
  await other.sync();
  await device().sync();
  const limited = { excludes: ["images/**"] };
  disk.set("images/a.bin", "private");
  const engine = device(limited);
  const preview = await engine.preview();
  const summary = await engine.forcePushSummary();
  const before = head()["Images/a.bin"];
  await engine.sync();
  expect(head()["Images/a.bin"]).toEqual(before);
  expect(preview.push).toEqual([]);
  expect(summary.drop).toEqual([]);
  peer.set("Images/a.bin", "new");
  await other.sync();
  const updated = head()["Images/a.bin"];
  disk.set("edit", "publish");
  const result = await device(limited).sync();
  expect(result.conflicts).toEqual([]);
  expect(head()["Images/a.bin"]).toEqual(updated);
  expect(disk.text("images/a.bin")).toBe("private");
  expect(head()["images/a.bin"]).toBeUndefined();
});

it("stops a forced push when the server loses the previewed head during CAS", async () => {
  await paired();
  const previewedHead = server.head;
  disk.set("p.md", "edit");
  const commit = server.commit.bind(server);
  vi.spyOn(server, "commit").mockImplementationOnce((...args) => {
    server.head = null;
    return commit(...args);
  });
  const result = await device().sync({ keepLocal: true, previewedHead });
  expect(result).toMatchObject({ status: "needs-continuity", continuity: { reason: "empty" } });
  expect(server.head).toBeNull();
  expect(store.state?.lastSyncedHead).toBe(previewedHead);
});

describe("stale planned inputs", () => {
  it("replans when a removal source disappears during the guard", async () => {
    await paired();
    peer.delete("p.md");
    await other.sync();
    await device({ protectPercent: 1, decideMassChange: async () => {
      disk.rename("p.md", "moved.md");
      return "apply-remote";
    } }).sync();
    expect(head()["moved.md"]).toBeDefined();
    expect(disk.removes).toEqual([]);
  });

  it("replans when a merge source disappears during download", async () => {
    await paired();
    disk.set("p.md", "mine");
    peer.set("p.md", "theirs");
    await other.sync();
    server.beforeGetBlob = () => {
      server.beforeGetBlob = null;
      disk.rename("p.md", "moved.md");
    };
    await device().sync();
    expect(disk.text("p.md")).toBe("theirs");
    expect(disk.text("moved.md")).toBe("mine");
  });

  it("propagates a read failure when the planned file still exists", async () => {
    await paired();
    peer.set("p.md", "theirs");
    await other.sync();
    const error = new Error("permission denied");
    server.beforeGetBlob = () => { vi.spyOn(disk, "read").mockRejectedValueOnce(error); };
    await expect(device().sync()).rejects.toBe(error);
    expect(disk.text("p.md")).toBe("base");
  });
});

it.each(["ordinary", "force", "push", "case"])("reserves empty directory names for %s conflicts", async kind => {
  await paired();
  disk.set("p.md", "local");
  if (kind === "case") disk.rename("p.md", "P.md");
  peer.set("p.md", "peer");
  await other.sync();
  const name = kind === "force" ? "phone" : "peer";
  const folder = conflictPath("p.md", name, now);
  disk.folders.add(folder);
  const engine = device({ mode: kind === "push" ? "push-only" : "two-way" });
  const [copy] = kind === "force" ? (await engine.forcePull()).parked : (await engine.sync()).conflicts;
  expect(copy).toBe(conflictPath("p.md", name, now, 2));
  expect(disk.folders.has(folder)).toBe(true);
  expect(disk.files.has(folder)).toBe(false);
  if (kind === "push") expect(head()[copy]).toBeDefined();
  else expect(disk.text(copy)).toBe(kind === "force" ? "local" : "peer");
});

describe("durable pull progress", () => {
  it.each(["move", "delete", "edit"])("respects a %s after a landed lane but before recovery", async change => {
    peer.set("a.md", "arrived");
    peer.set("b.md", "waiting");
    await other.sync();
    const killed = new FakeStore();
    let receipts = "";
    server.beforeGetBlob = hash => {
      if (hash !== head()["b.md"].h) return;
      killed.state = structuredClone(store.state);
      receipts = disk.receipts;
      throw new Error("killed");
    };
    await expect(device({ lanes: 1 }).sync()).rejects.toThrow("killed");
    server.beforeGetBlob = null;
    expect(disk.text("a.md")).toBe("arrived");
    if (change === "move") disk.rename("a.md", "moved.md");
    if (change === "delete") disk.delete("a.md");
    if (change === "edit") disk.set("a.md", "edited");
    disk.receipts = receipts;
    const recovered = await device({ store: killed }).sync();
    expect(recovered.conflicts).toEqual([]);
    expect(disk.text("b.md")).toBe("waiting");
    if (change === "edit") expect(disk.text("a.md")).toBe("edited");
    else expect(head()["a.md"]).toBeUndefined();
    await other.sync();
    if (change === "move") expect(peer.text("moved.md")).toBe("arrived");
    if (change === "edit") expect(peer.text("a.md")).toBe("edited");
    else expect(peer.files.has("a.md")).toBe(false);
  });

  it("recognizes a clean merge even before the lane can acknowledge its write", async () => {
    await paired("a\nb\nc\n");
    disk.set("p.md", "a\nb\nC\n");
    peer.set("p.md", "A\nb\nc\n");
    await other.sync();
    const write = disk.write.bind(disk);
    const killed = new FakeStore();
    let receipts = "";
    vi.spyOn(disk, "write").mockImplementationOnce(async (...args) => {
      await write(...args);
      killed.state = structuredClone(store.state);
      receipts = disk.receipts;
      throw new Error("killed");
    });
    await expect(device().sync()).rejects.toThrow("killed");
    expect(disk.text("p.md")).toBe("A\nb\nC\n");
    peer.set("p.md", "a\nb\nc\n");
    await other.sync();
    disk.receipts = receipts;
    const recovered = await device({ store: killed }).sync();
    expect(recovered.conflicts).toEqual([]);
    expect(disk.text("p.md")).toBe("a\nb\nC\n");
    await other.sync();
    expect(peer.text("p.md")).toBe("a\nb\nC\n");
  });
});

it("batches progress without rewriting the full state per file", async () => {
  for (let i = 0; i < 1000; i++) peer.set(`file-${i}.md`, "remote");
  await other.sync();
  const append = vi.spyOn(disk.pullLog, "append");
  const pass = await device().sync();
  expect(pass.pulled).toBe(1000);
  expect(disk.files.size).toBe(1000);
  expect(store.saves).toBe(3);
  expect(append.mock.calls.length).toBeLessThan(1000);
});

it("keeps the move of a landed force-pull file across termination", async () => {
  peer.set("a.md", "landed");
  peer.set("b.md", "waiting");
  await other.sync();
  const write = disk.write.bind(disk);
  const killed = new FakeStore();
  let receipts = "";
  const spy = vi.spyOn(disk, "write").mockImplementation(async (...args) => {
    if (args[0] === "b.md") {
      killed.state = structuredClone(store.state);
      receipts = disk.receipts;
      throw new Error("killed");
    }
    await write(...args);
  });
  await expect(device({ lanes: 1 }).forcePull()).rejects.toThrow("killed");
  spy.mockRestore();
  disk.receipts = receipts;
  disk.rename("a.md", "moved.md");
  await device({ store: killed }).sync();
  expect([...disk.files.keys()].sort()).toEqual(["b.md", "moved.md"]);
  expect(Object.keys(head()).sort()).toEqual(["b.md", "moved.md"]);
});

it("retains landed evidence but not an absorbed parent when the receipt write fails", async () => {
  peer.set("a.md", "arrived");
  peer.set("b.md", "waiting");
  await other.sync();
  const failure = new Error("append failed");
  vi.spyOn(disk.pullLog, "append").mockRejectedValueOnce(failure);
  await expect(device({ lanes: 1 }).sync()).rejects.toBe(failure);
  expect(store.state?.lastSyncedHead).toBeNull();
  expect(disk.files.has("b.md")).toBe(false);
  disk.delete("a.md");
  await device().sync();
  expect([...disk.files.keys()]).toEqual(["b.md"]);
});

describe("the last copy of an unpublished binary", () => {
  it.each(["merge", "force replace", "force remove"])("rechecks the parked bytes before %s", async kind => {
    peer.set("p.bin", "base");
    await other.sync();
    await device().sync();
    const initial = store.state!.lastSyncedHead;
    disk.set("p.bin", "mine");
    if (kind === "force remove") peer.delete("p.bin");
    else peer.set("p.bin", "remote", now + 1);
    await other.sync();

    const write = disk.write.bind(disk);
    const copies: string[] = [];
    disk.write = async (path, data, check) => {
      await write(path, data, check);
      if (path.includes(".conflict-")) {
        copies.push(path);
        // Same length but no longer the backup that justified the destructive step.
        disk.set(path, "late");
      }
    };
    const engine = device();
    const run = () => kind === "merge" ? engine.sync() : engine.forcePull(server.head!);
    const result = run();
    await expect(result).rejects.toBeInstanceOf(FileChangedError);
    expect(copies.length).toBeGreaterThan(1);
    expect(disk.text("p.bin")).toBe("mine");
    expect(store.state?.lastSyncedHead).toBe(initial);
    for (const copy of copies) expect(disk.text(copy)).toBe("late");

    disk.write = write;
    await run();
    expect([...disk.files.keys()].some(path => path.includes(".conflict-") && disk.text(path) === "mine")).toBe(true);
    if (kind === "force remove") expect(disk.files.has("p.bin")).toBe(false);
    else expect(disk.text("p.bin")).toBe("remote");
  });

  it("replans only a vanished backup, without replaying completed force writes", async () => {
    peer.set("a.bin", "first");
    peer.set("p.bin", "remote");
    await other.sync();
    disk.set("p.bin", "mine");
    const write = disk.write.bind(disk);
    let parks = 0;
    disk.write = async (path, data, check) => {
      if (path.includes(".conflict-")) {
        expect(disk.text("p.bin")).toBe("mine");
        expect(store.state?.pendingPull?.find(i => i.disk === "p.bin")?.backup?.path).toBe(path);
        await write(path, data, check);
        if (++parks === 1) disk.delete(path);
      } else await write(path, data, check);
    };
    const result = await device({ lanes: 1 }).forcePull();
    expect(parks).toBe(2);
    expect(result.parked).toHaveLength(1);
    expect(disk.text(result.parked[0])).toBe("mine");
    expect(disk.text("p.bin")).toBe("remote");
    expect(disk.writes.filter(p => p === "a.bin")).toHaveLength(1);
  });
});

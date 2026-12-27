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
      disk.beforeRead = (p, n) => {
        if (p === "upload.md" && n === 3) disk.set(p, "changed");
      };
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
  it("asks before adopting or refilling an unexpectedly empty remote", async () => {
    await paired();
    const previous = server.head;
    server.head = null;
    expect((await device().preview()).continuity).toMatchObject({ head: null, lastHead: previous, walked: 0 });
    expect((await device().sync()).status).toBe("needs-continuity");
    disk.set("extra.md", "edit");
    expect((await device().sync()).status).toBe("needs-continuity");
    expect(server.head).toBeNull();
    expect(store.state?.lastSyncedHead).toBe(previous);
    await device({ decideContinuity: async () => "continue" }).sync();
    expect(Object.keys(head()).sort()).toEqual(["extra.md", "p.md"]);
  });
});

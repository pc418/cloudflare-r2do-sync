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

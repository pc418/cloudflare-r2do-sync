import { conflictPath } from "../src/merge";
import { beforeEach, expect, it } from "vitest";
import { SyncEngine, type SyncEngineOptions } from "../src/sync";
import { FakeServer, FakeStore, FakeVault } from "./fakes";

let api: FakeServer;
let disk: FakeVault;
let store: FakeStore;
let peer: FakeVault;
let other: SyncEngine;

function device(options: Partial<SyncEngineOptions> = {}) {
  return new SyncEngine({ api, vault: disk, store, deviceName: "phone", maxBlobBytes: 1024,
    protectPercent: 100, ...options });
}

beforeEach(() => {
  api = new FakeServer();
  disk = new FakeVault();
  store = new FakeStore();
  peer = new FakeVault();
  other = device({ vault: peer, store: new FakeStore(), deviceName: "peer" });
});

async function seed(files: Record<string, string> = { "a.md": "base" }) {
  for (const [path, text] of Object.entries(files)) peer.set(path, text);
  await other.sync();
  await device().sync();
}

function names() {
  const m = api.manifests.get(api.head!)!;
  if (m.v !== 1) throw new Error("expected plain snapshot");
  return Object.keys(m.files).sort();
}

it.each(["old", "new", "during scan", "before commit"])("does not publish a split move (%s)", async when => {
  await seed();
  const move = () => disk.rename("a.md", "b.md");
  const engine = device({ onCheckpoint: async phase => {
    if (when === "before commit" && phase === "commit" && disk.files.has("a.md")) {
      move();
      engine.markDirty(["a.md", "b.md"]);
    }
  } });
  if (when === "during scan") disk.beforeRead = path => {
    disk.beforeRead = null;
    if (path === "a.md") move();
  };
  else if (when === "before commit") disk.set("fresh", "new");
  else {
    move();
    engine.markDirty([when === "old" ? "a.md" : "b.md"]);
  }
  await engine.sync();
  expect(names()).toEqual(when === "before commit" ? ["b.md", "fresh"] : ["b.md"]);
});

it.each([true, false])("follows each edited child through a folder move (mover publishes first: %s)", async remoteMove => {
  await seed({ "old/p.md": "base", "old/q.bin": "other", same: "base" });
  const [mover, editor] = remoteMove ? [peer, disk] : [disk, peer];
  for (const child of ["p.md", "q.bin"]) {
    mover.rename(`old/${child}`, `new/${child}`);
    editor.set(`old/${child}`, `edited ${child}`);
  }
  await other.sync();
  const phone = device();
  const preview = await phone.preview();
  expect(preview.pull).toEqual([
    { path: "new/p.md", action: "write" }, { path: "new/q.bin", action: "write" },
    ...(remoteMove ? [{ path: "old/p.md", action: "delete" }, { path: "old/q.bin", action: "delete" }] : []),
  ]);
  const pass = await phone.sync();
  expect(preview.push).toEqual(pass.pushedChanges.map(({ path, action }) => ({ path, action })));
  expect(names()).toEqual(["new/p.md", "new/q.bin", "same"]);
  await other.sync();
  for (const v of [disk, peer]) {
    expect([...v.files.keys()].sort()).toEqual(names());
    expect(v.text("new/p.md")).toBe("edited p.md");
    expect(v.text("new/q.bin")).toBe("edited q.bin");
  }
});

it.each([true, false])("recognizes a shared destination with a single unchanged mover (remote: %s)", async remoteMove => {
  await seed();
  for (const v of [disk, peer]) v.rename("a.md", "b.md");
  (remoteMove ? disk : peer).set("b.md", "edited");
  await other.sync();
  await device().sync();
  await other.sync();
  expect(names()).toEqual(["b.md"]);
  expect(disk.text("b.md")).toBe("edited");
  expect(peer.text("b.md")).toBe("edited");
});

it.each(["two sources", "two targets", "conflict", "edited move"])("retains both versions without unique evidence (%s)", async kind => {
  await seed(kind === "two sources" ? { "a.md": "base", c: "base" } : undefined);
  const dest = kind === "conflict" ? conflictPath("a.md", "phone", Date.now()) : "b.md";
  peer.rename("a.md", dest);
  if (kind === "two sources") peer.delete("c");
  if (kind === "two targets") peer.set("z", "base");
  if (kind === "edited move") peer.set(dest, "moved edit");
  disk.set("a.md", "edited");
  await other.sync();
  await device().sync();
  expect(disk.text("a.md")).toBe("edited");
  expect(disk.text(dest)).toBe(peer.text(dest));
});

it.each([true, false])("journals the edit before writing and recovers without a second copy (remote move: %s)", async remoteMove => {
  await seed();
  (remoteMove ? peer : disk).rename("a.md", "b.md");
  (remoteMove ? disk : peer).set("a.md", "edited");
  await other.sync();
  const write = disk.write.bind(disk);
  disk.write = async (path, bytes, check) => {
    expect(store.state?.pendingPull?.some(intent => intent.disk === "b.md")).toBe(true);
    await write(path, bytes, check);
    throw new Error("interrupted");
  };
  await expect(device({ lanes: 1 }).sync()).rejects.toThrow("interrupted");
  disk.write = write;
  expect(disk.text("b.md")).toBe("edited");
  await device().sync();
  await other.sync();
  expect(names()).toEqual(["b.md"]);
  expect(peer.text("b.md")).toBe("edited");
});

it("keeps the source until a remote move has a verified destination", async () => {
  await seed();
  peer.rename("a.md", "z.md");
  await other.sync();
  api.beforeGetBlob = () => { throw new Error("offline"); };
  await expect(device({ lanes: 1 }).sync()).rejects.toThrow("offline");
  expect(disk.text("a.md")).toBe("base");
  api.beforeGetBlob = null;
  await device().sync();
  expect([...disk.files.keys()]).toEqual(["z.md"]);
});

it.each([true, false])("keeps one spelling when an edit follows a case change (remote move: %s)", async remoteMove => {
  await seed();
  (remoteMove ? peer : disk).rename("a.md", "A.md");
  (remoteMove ? disk : peer).set("a.md", "edited");
  await other.sync();
  const engine = device();
  expect((await engine.preview()).push.some(item => item.path.includes(".conflict-"))).toBe(false);
  await engine.sync();
  await other.sync();
  expect(names()).toEqual(["A.md"]);
  for (const v of [peer, disk]) {
    expect(v.files.size).toBe(1);
    expect(v.text([...v.files.keys()][0])).toBe("edited");
  }
});

it("does not mistake two unrelated event endpoints for a complete journal", async () => {
  await seed({ "a.md": "first", "b.md": "second" });
  disk.rename("a.md", "c.md");
  disk.rename("b.md", "d.md");
  const engine = device();
  engine.markDirty(["a.md", "d.md"]);
  await engine.sync();
  expect(names()).toEqual(["c.md", "d.md"]);
});

it("replans a move after losing the commit race to an edit", async () => {
  await seed();
  disk.rename("a.md", "b.md");
  peer.set("a.md", "edited");
  let raced = false;
  const engine = device({ onCheckpoint: async phase => {
    if (phase === "commit" && !raced) {
      raced = true;
      await other.sync();
    }
  } });
  await engine.sync();
  expect(names()).toEqual(["b.md"]);
  expect(disk.text("b.md")).toBe("edited");
});

it("rechecks the new copy before trashing the only local edit", async () => {
  await seed();
  peer.rename("a.md", "b.md");
  disk.set("a.md", "edited");
  await other.sync();
  const remove = disk.remove.bind(disk);
  disk.remove = async (path, check) => {
    disk.set("b.md", "different");
    await remove(path, check);
  };
  await device().sync();
  expect(disk.text("a.md")).toBe("edited");
  expect(disk.text("b.md")).toBe("different");
});

it.each([true, false])("a partial pull does not turn an ambiguous move into a unique one (remote: %s)", async remoteMove => {
  await seed({ "a.md": "base", "b.md": "base" });
  const [mover, editor] = remoteMove ? [peer, disk] : [disk, peer];
  mover.delete("a.md");
  mover.rename("b.md", "z.md");
  if (!remoteMove) editor.set("a.md", "other edit");
  editor.set("b.md", "edited");
  await other.sync();
  const write = disk.write.bind(disk);
  disk.write = async (path, bytes, check) => {
    if (path === (remoteMove ? "z.md" : "b.md")) throw new Error("interrupted");
    await write(path, bytes, check);
  };
  await expect(device({ lanes: 1 }).sync()).rejects.toThrow("interrupted");
  disk.write = write;
  await device().sync();
  expect(disk.text("b.md")).toBe("edited");
  expect(disk.text("z.md")).toBe("base");
});

it.each(["b.md", "A.md"])("preserves an edit exceeding the scan limit after moving to %s", async dest => {
  await seed();
  disk.rename("a.md", dest);
  peer.set("a.md", "larger edit");
  await other.sync();
  const engine = device({ maxBlobBytes: 5 });
  const preview = await engine.preview();
  const pass = await engine.sync();
  await other.sync();
  expect(peer.text("a.md")).toBe("larger edit");
  expect(disk.text(dest === "A.md" ? dest : "a.md")).toBe("larger edit");
  expect(names()).toEqual(dest === "A.md" ? ["a.md"] : ["a.md", dest]);
  expect(preview.push).toEqual(pass.pushedChanges.map(({ path, action }) => ({ path, action })));
});

it.each(["existing destination", "second source"])("does not infer a move across scope widening: %s", async kind => {
  peer.set("a.md", "base");
  peer.set("Archive/b.md", "base");
  await other.sync();
  await device({ excludes: ["Archive/**"] }).sync();
  disk.set("a.md", "edited");
  peer.delete("a.md");
  const dest = kind === "second source" ? "c.md" : "Archive/b.md";
  if (kind === "second source") peer.rename("Archive/b.md", dest);
  await other.sync();
  const engine = device();
  const preview = await engine.preview();
  await engine.sync();
  await other.sync();
  expect(names()).toEqual(["a.md", dest].sort());
  for (const vault of [disk, peer]) {
    expect(vault.text("a.md")).toBe("edited");
    expect(vault.text(dest)).toBe("base");
  }
  expect(preview.pull).toEqual([{ path: dest, action: "write" }]);
});

it.each(["rename", "edit"])("recognizes a unique %s after an ordinary download was planned", async kind => {
  await seed();
  if (kind === "rename") peer.set("a.md", "edited");
  else peer.rename("a.md", "b.md");
  await other.sync();
  api.beforeGetBlob = () => {
    api.beforeGetBlob = null;
    if (kind === "rename") disk.rename("a.md", "b.md");
    else throw new Error("offline");
  };
  if (kind === "edit") {
    await expect(device().sync()).rejects.toThrow("offline");
    disk.set("a.md", "edited");
  }
  await device().sync();
  await other.sync();
  expect(names()).toEqual(["b.md"]);
  for (const vault of [disk, peer]) expect(vault.text("b.md")).toBe("edited");
});

it("keeps just the renamed spelling when concurrent edits are identical", async () => {
  await seed();
  disk.rename("a.md", "A.md");
  disk.set("A.md", "same edit");
  peer.set("a.md", "same edit");
  await other.sync();
  const engine = device();
  const preview = await engine.preview();
  await engine.sync();
  expect(names()).toEqual(["A.md"]);
  expect([...disk.files.keys()]).toEqual(["A.md"]);
  expect(disk.text("A.md")).toBe("same edit");
  expect(preview.pull).toEqual([]);
});

it.each([false, true])("checks names without reading unrelated files for identical sources (split: %s)", async split => {
  await seed({ "a.md": "same", "b.md": "same", quiet: "unrelated" });
  disk.rename("a.md", "c.md");
  if (split) disk.rename("b.md", "d.md");
  const engine = device();
  engine.markDirty(["a.md", split ? "d.md" : "c.md"]);
  disk.listCalls = 0;
  disk.reads.length = 0;
  await engine.sync();
  expect(names()).toEqual(split ? ["c.md", "d.md", "quiet"] : ["b.md", "c.md", "quiet"]);
  expect(disk.listCalls).toBeGreaterThan(0);
  expect(disk.reads).not.toContain("quiet");
  expect(disk.reads).not.toContain("b.md");
});

it("preserves both unpublished versions when neither shared destination matches the source", async () => {
  await seed({ "a.bin": "base" });
  for (const v of [disk, peer]) v.rename("a.bin", "b.bin");
  disk.set("b.bin", "mine");
  peer.set("b.bin", "theirs");
  await other.sync();
  await device().sync();
  await other.sync();
  expect(names()).toHaveLength(2);
  for (const v of [disk, peer]) {
    expect(v.files.has("a.bin")).toBe(false);
    expect(names().map(path => v.text(path)).sort()).toEqual(["mine", "theirs"]);
  }
});

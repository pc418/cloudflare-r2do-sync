import { beforeEach, describe, expect, it, vi } from "vitest";
import { SyncEngine } from "../src/sync";
import { VaultCrypto } from "../src/crypto";
import { describePass, entryFromResult } from "../src/log";
import { FakeServer, FakeStore, FakeVault } from "./fakes";

const remote = "Images/icon.png";
const local = "images/icon.png";
let server: FakeServer;
let disk: FakeVault;
let store: FakeStore;
let engine: SyncEngine;

function device(overrides: Partial<ConstructorParameters<typeof SyncEngine>[0]> = {}) {
  return new SyncEngine({
    vault: disk, api: server, store, deviceName: "phone", excludes: [], maxBlobBytes: 1024,
    ...overrides,
  });
}

function headFiles() {
  const m = server.manifests.get(server.head!)!;
  if (m.v !== 1) throw new Error("expected plaintext");
  return m.files;
}

async function pair() {
  disk.set(local, "abc");
  await server.seedRemoteCommit({ [remote]: "abc" });
  await engine.sync();
}

beforeEach(() => {
  server = new FakeServer();
  disk = new FakeVault();
  store = new FakeStore();
  engine = device();
});

describe("case aliases", () => {
  it("refreshes legacy local metadata once before caching an unchanged parent", async () => {
    const head = await server.seedRemoteCommit({ [remote]: "abc" });
    disk.set(remote, "abc", 123);
    store.state = { lastSyncedHead: head, files: { [remote]: { ...headFiles()[remote], mtime: 123 } } };
    expect((await engine.sync()).status).toBe("unchanged");
    expect(store.state.files).toEqual(headFiles());
    expect((await device().sync()).status).toBe("unchanged");
    expect(server.manifestFetches).toEqual([head]);
  });

  it("propagates a local conflict-copy deletion across an unrelated peer edit", async () => {
    const copy = "images/icon.conflict-peer-260101-1000.png";
    const peer = new FakeVault();
    const other = device({ vault: peer, store: new FakeStore(), deviceName: "peer" });
    peer.set("Images/icon.conflict-peer-260101-1000.png", "abc");
    disk.set(copy, "abc");
    await other.sync();
    await engine.sync();
    disk.delete(copy);
    peer.set("note.md", "edit");
    await other.sync();
    await device().sync();
    expect(Object.keys(headFiles())).toEqual(["note.md"]);
    await other.sync();
    expect([...peer.files.keys()]).toEqual(["note.md"]);
    expect([...disk.files.keys()]).toEqual(["note.md"]);
  });

  it("still takes an edited remote file over a local deletion", async () => {
    await pair();
    disk.delete(local);
    const head = await server.seedRemoteCommit({ [remote]: "changed" });
    await engine.sync();
    expect(disk.text(remote)).toBe("changed");
    expect(server.head).toBe(head);
  });

  it("carries the actual excluded parent entry on a forced push at the same head", async () => {
    await pair();
    const entry = headFiles()[remote];
    disk.delete(local);
    disk.set("new.md", "new");
    const limited = device({ excludes: ["Images/**"] });
    const summary = await limited.forcePushSummary();
    expect(summary).toMatchObject({ carried: 1, drop: [] });
    await limited.sync({ keepLocal: true, previewedHead: summary.head });
    expect(headFiles()[remote]).toEqual(entry);
    expect(store.state?.files).toEqual(headFiles());
  });

  it("carries an unscanned case-group member without repeatedly parking it", async () => {
    const limited = device({ onlyPaths: ["note.md"] });
    await server.seedRemoteCommit({ "Note.md": "outside", "note.md": "inside" });
    const original = headFiles()["Note.md"];
    const first = await limited.sync();
    expect(first.conflicts).toHaveLength(1);
    expect(headFiles()["Note.md"]).toEqual(original);
    expect(headFiles()[first.conflicts[0]]).toEqual(original);
    const peer = new FakeVault();
    peer.set("extra.md", "edit");
    await device({ vault: peer, store: new FakeStore(), onlyPaths: ["extra.md"] }).sync();
    const head = server.head;
    expect((await limited.sync()).conflicts).toEqual([]);
    expect(server.head).toBe(head);
  });

  it("publishes a third spelling after a peer edit, even after reloading", async () => {
    await pair();
    disk.rename(local, "IMAGES/icon.png");
    await server.seedRemoteCommit({ [remote]: "abc", "note.md": "edit" });
    await device().sync();
    expect(Object.keys(headFiles()).sort()).toEqual(["IMAGES/icon.png", "note.md"]);
    expect((await device().sync()).status).toBe("unchanged");
  });

  it("does not answer a racing commit that already published the new spelling", async () => {
    await pair();
    disk.rename(local, "IMAGES/icon.png");
    const commit = server.commit.bind(server);
    const attempts = vi.spyOn(server, "commit").mockImplementationOnce(async (...args) => {
      await server.seedRemoteCommit({ "IMAGES/icon.png": "abc" });
      return commit(...args);
    });
    expect((await engine.sync()).status).toBe("pulled");
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(store.state?.files).toEqual(headFiles());
  });

  it("retains the rename through a lost CAS and a stop after absorbing a head", async () => {
    await pair();
    disk.rename(local, "IMAGES/icon.png");
    const absorbed = await server.seedRemoteCommit({ [remote]: "abc", "note.md": "edit" });
    const commit = server.commit.bind(server);
    vi.spyOn(server, "commit").mockImplementationOnce(async (...args) => {
      await server.seedRemoteCommit({ [remote]: "abc" });
      return commit(...args);
    });
    const result = await device({ protectPercent: 1 }).sync();
    expect(result.status).toBe("needs-decision");
    expect(store.state?.lastSyncedHead).toBe(absorbed);
    await device({ protectPercent: 100 }).sync();
    expect(Object.keys(headFiles())).toEqual(["IMAGES/icon.png"]);
  });

  it("refuses to migrate an unsynced addition beside an unscanned remote spelling", async () => {
    const limited = device({ onlyPaths: ["note.md"] });
    await server.seedRemoteCommit({ "Note.md": "remote" });
    await limited.sync();
    disk.set("note.md", "local");
    const key = await VaultCrypto.create(new Uint8Array(32).fill(3));
    await expect(limited.migrateEncryption(key)).rejects.toThrow(/sync under the current/);
  });

  it("keeps the pair through migration and a subsequent peer deletion", async () => {
    await pair();
    const crypto = await VaultCrypto.create(new Uint8Array(32).fill(4));
    await engine.migrateEncryption(crypto);
    const rebuilt = device({ crypto, protectPercent: 100 });
    expect((await rebuilt.sync()).status).toBe("unchanged");
    const peer = new FakeVault();
    const other = device({ vault: peer, store: new FakeStore(), deviceName: "peer", crypto });
    await other.sync();
    peer.delete(remote);
    await other.sync();
    const head = server.head;
    await rebuilt.sync();
    expect(disk.files.size).toBe(0);
    expect(server.head).toBe(head);
  });

  it("counts a dropped case-group member even when its bytes survive", async () => {
    await server.seedRemoteCommit({ "Note.md": "abc", "note.md": "abc" });
    disk.set("note.md", "abc");
    const summary = await engine.forcePushSummary();
    expect(summary.drop).toEqual(["Note.md"]);
    await engine.sync({ keepLocal: true, previewedHead: summary.head });
    expect(Object.keys(headFiles())).toEqual(["note.md"]);
  });

  it("previews and reports the rename relative to its actual parent", async () => {
    disk.set(remote, "abc");
    await engine.sync();
    disk.rename(remote, local);
    await server.seedRemoteCommit({ [remote]: "abc", "note.md": "edit" });
    const changes = [{ path: remote, action: "delete" }, { path: local, action: "add" }];
    expect((await engine.preview()).push).toEqual(changes);
    const pass = await engine.sync();
    expect(pass.pushedChanges).toMatchObject(changes);
    expect(describePass(pass, { verbose: true })).toContain(local);
    expect(entryFromResult(pass, 0).detail).toContain("+1/-1 files");
    expect(Object.keys(headFiles()).sort()).toEqual([local, "note.md"]);
  });

  it("does not advertise a spelling-only push in push-only mode", async () => {
    disk.set(local, "abc");
    const head = await server.seedRemoteCommit({ [remote]: "abc" });
    const push = device({ mode: "push-only" });
    expect((await push.preview()).push).toEqual([]);
    expect((await push.sync()).pushedChanges).toEqual([]);
    expect(server.head).toBe(head);
    expect(store.state?.files).toEqual(headFiles());
  });

  it.each(["forcePull", "restoreAll"] as const)("%s uses the scanned spelling without making a copy", async (method) => {
    disk.set(local, "abc");
    const head = await server.seedRemoteCommit({ [remote]: "abc" });
    if (method === "forcePull") expect((await engine.forcePullSummary()).park).toEqual([]);
    await engine[method](head);
    expect([...disk.files.keys()]).toEqual([local]);
    expect(disk.text(local)).toBe("abc");
  });

  it("routes edits and a three-way merge through the pair, not through copies", async () => {
    const peer = new FakeVault();
    const other = device({ vault: peer, store: new FakeStore(), deviceName: "peer" });
    peer.set("Note.md", "first\n");
    disk.set("note.md", "first\n");
    await other.sync();
    await engine.sync();
    disk.set("note.md", "one\ntwo\nthree\n");
    engine.markDirty(["note.md"]);
    expect((await engine.sync()).pushedChanges).toEqual([{ path: "Note.md", action: "update", lines: 2 }]);
    await other.sync();
    expect(peer.text("Note.md")).toBe("one\ntwo\nthree\n");
    peer.set("Note.md", "ONE\ntwo\nthree\n");
    disk.set("note.md", "one\ntwo\nTHREE\n");
    await other.sync();
    expect((await device().sync()).merged).toBe(1);
    await other.sync();
    expect(peer.text("Note.md")).toBe("ONE\ntwo\nTHREE\n");
    expect(disk.text("note.md")).toBe(peer.text("Note.md"));
    expect(Object.keys(headFiles())).toEqual(["Note.md"]);
  });

  it("publishes the listed name when both journaled spellings stat as the same file", async () => {
    disk.set("X.md", "one");
    await engine.sync();
    disk.rename("X.md", "x.md");
    vi.spyOn(disk, "stat").mockImplementation(async (path) => ({ path, size: 3, mtime: 1 }));
    vi.spyOn(disk, "read").mockImplementation(async () => new TextEncoder().encode("one"));
    engine.markDirty(["X.md", "x.md"]);
    await engine.sync();
    expect(Object.keys(headFiles())).toEqual(["x.md"]);
  });

  it("keeps both real directory entries on a case-sensitive disk", async () => {
    disk.set("X.md", "one");
    await engine.sync();
    disk.set("x.md", "one");
    engine.markDirty(["x.md"]);
    await engine.sync();
    expect(Object.keys(headFiles()).sort()).toEqual(["X.md", "x.md"]);
    const head = await server.seedRemoteCommit({ "X.md": "one", "x.md": "two" });
    await engine.sync();
    expect(disk.text("X.md")).toBe("one");
    expect(disk.text("x.md")).toBe("two");
    expect(server.head).toBe(head);
  });

  it.each([false, true])("keeps a new child's spelling in a differently cased folder (pullOnly: %s)", async (pullOnly) => {
    const write = disk.write.bind(disk);
    vi.spyOn(disk, "write").mockImplementation((path, bytes) => write(path.toLowerCase(), bytes));
    const head = await server.seedRemoteCommit({ [remote]: "abc" });
    expect((await engine.sync({ pullOnly })).pushedChanges).toEqual([]);
    expect([...disk.files.keys()]).toEqual([local]);
    expect(store.state?.files).toEqual(headFiles());
    expect((await device().sync()).status).toBe("unchanged");
    expect(server.head).toBe(head);
  });

  it("applies a remote edit at the local spelling and reports the local line delta", async () => {
    await pair();
    const head = await server.seedRemoteCommit({ [remote]: "one\ntwo" });
    expect((await engine.preview()).pull).toEqual([{ path: local, action: "write" }]);
    const pass = await engine.sync();
    expect(pass.pulledChanges).toEqual([{ path: local, action: "update", lines: 1 }]);
    expect(disk.text(local)).toBe("one\ntwo");
    expect(server.head).toBe(head);
    expect(store.state?.files).toEqual(headFiles());
  });

  it("does not multiply paths when a folder and one child change case", async () => {
    const peer = new FakeVault();
    const other = device({ vault: peer, store: new FakeStore(), deviceName: "peer" });
    disk.set(remote, "abc");
    disk.set("Images/B.png", "def");
    await engine.sync();
    await other.sync();
    disk.rename(remote, local);
    disk.rename("Images/B.png", "images/b.png");
    await engine.sync();
    const head = server.head;
    for (let i = 0; i < 3; i++) {
      await other.sync();
      await engine.sync();
      expect(Object.keys(headFiles()).sort()).toEqual(["images/b.png", local]);
      expect(server.head).toBe(head);
      expect(disk.files.size).toBe(2);
      expect(peer.files.size).toBe(2);
    }
  });

  it.each(["local", "peer"])("carries an oversized alias after a %s edit", async (writer) => {
    await pair();
    const large = "z".repeat(1025);
    if (writer === "local") disk.set(local, large);
    else await server.seedRemoteCommit({ [remote]: large });
    const parent = headFiles()[remote];
    const preview = await engine.preview();
    const summary = await engine.forcePushSummary();
    const pass = await engine.sync();
    expect(headFiles()[remote]).toEqual(parent);
    expect(preview.push).toEqual([]);
    if (writer === "local") expect(summary).toMatchObject({ carried: 1, drop: [] });
    expect(pass.pushedChanges).toEqual([]);
    expect(disk.text(local)).toBe(large);
    expect(store.state?.aliases).toEqual({});
    expect(await engine.forcePushSummary()).toMatchObject({ carried: 1, drop: [] });
    await server.seedRemoteCommit({ [remote]: writer === "local" ? "abc" : large, "peer.md": "edit" });
    const head = server.head;
    expect((await device().sync()).conflicts).toEqual([]);
    expect(server.head).toBe(head);
    expect(disk.text(local)).toBe(large);
  });

  it("preserves an edit to a paired path during a remote download", async () => {
    await pair();
    await server.seedRemoteCommit({ [remote]: "peer" });
    const fetch = server.getBlob.bind(server);
    vi.spyOn(server, "getBlob").mockImplementationOnce(async (hash) => {
      disk.set(local, "edited during download");
      return fetch(hash);
    });
    const retry = await engine.sync();
    expect(retry.conflicts).toHaveLength(1);
    expect([disk.text(local), disk.text(retry.conflicts[0])].sort()).toEqual([
      "edited during download", "peer",
    ]);
  });

  it("preserves an edit to a paired path during deletion approval", async () => {
    await pair();
    await server.seedRemoteCommit({});
    const guarded = device({
      protectPercent: 1,
      decideMassChange: async () => {
        disk.set(local, "edited during approval");
        return "apply-remote";
      },
    });
    await guarded.sync();
    expect(Object.keys(headFiles())).toEqual([local]);
    expect(disk.text(local)).toBe("edited during approval");
  });

  it("does not write a stale clean merge over a newer edit to a paired note", async () => {
    disk.set("note.md", "first\nmiddle\nlast\n");
    await server.seedRemoteCommit({ "Note.md": "first\nmiddle\nlast\n" });
    await engine.sync();
    disk.set("note.md", "first\nmiddle\nLAST\n");
    await server.seedRemoteCommit({ "Note.md": "FIRST\nmiddle\nlast\n" });
    const fetch = server.getBlob.bind(server);
    vi.spyOn(server, "getBlob").mockImplementation(async (hash) => {
      // The ancestor download follows the read of our input to diff3.
      if (hash === store.state?.files["Note.md"].h) disk.set("note.md", "first\nmiddle\nNEW\n");
      return fetch(hash);
    });
    await engine.sync();
    expect(disk.text("note.md")).toBe("FIRST\nmiddle\nNEW\n");
  });

  it("publishes an edit made after matching a pair during the first pull", async () => {
    disk.set(local, "abc");
    await server.seedRemoteCommit({ [remote]: "abc", "peer.md": "other" });
    const fetch = server.getBlob.bind(server);
    vi.spyOn(server, "getBlob").mockImplementationOnce(async (hash) => {
      disk.set(local, "new local bytes");
      return fetch(hash);
    });
    const pass = await engine.sync();
    expect(pass.pushedChanges).toMatchObject([{ path: remote, action: "update" }]);
    expect(Object.keys(headFiles()).sort()).toEqual([remote, "peer.md"]);
    expect(server.blobs.get(headFiles()[remote].h)).toEqual(new TextEncoder().encode("new local bytes"));
    expect(store.state?.aliases).toEqual({ [remote]: local });
  });

  it("does not publish a cached disk spelling after narrowing scope", async () => {
    await pair();
    const original = headFiles()[remote];
    // Rebuild from a cache that includes the original disk inventory.
    store.state!.inventory = Object.fromEntries((await disk.list()).map((file) => [file.path, file]));
    const limited = device({ excludes: ["Images/**", "images/**"] });
    disk.set("other.md", "unrelated");
    limited.markDirty(["other.md"]);
    await limited.sync();
    expect(Object.keys(headFiles()).sort()).toEqual([remote, "other.md"]);
    expect(headFiles()[remote]).toEqual(original);
    expect(store.state?.aliases).toEqual({});
  });

  it("does not offer the released journal reader an inventory in a different spelling", async () => {
    await pair();
    expect(store.state?.inventory).toBeUndefined();
    disk.set(local, "new bytes");
    engine.markDirty([local]);
    await engine.sync();
    expect(store.state?.inventory).toBeUndefined();
    expect(Object.keys(headFiles())).toEqual([remote]);
  });
});

it("previews the actual parked file of a paired binary conflict", async () => {
  const peer = new FakeVault();
  const other = device({ vault: peer, store: new FakeStore(), deviceName: "peer" });
  peer.set(remote, "abc");
  await other.sync();
  disk.set(local, "abc");
  const phone = device({ now: () => 1_754_000_000_000 });
  await phone.sync();
  disk.set(local, "mine", 10);
  peer.set(remote, "theirs", 20);
  await other.sync();
  const preview = await phone.preview();
  const pass = await phone.sync();
  const [copy] = pass.conflicts;
  expect(disk.text(copy)).toBe("mine");
  expect(preview.push).toEqual([{ path: copy, action: "add" }]);
  expect(preview.pull).toEqual([{ path: local, action: "write" }, { path: copy, action: "write" }]);
});

it.each(["delete", "move"])("does not preview republishing the disk alias after a remote %s", async kind => {
  await pair();
  engine = device({ protectPercent: 100 });
  await server.seedRemoteCommit(kind === "move" ? { "new.png": "abc" } : {});
  const preview = await engine.preview();
  const pass = await engine.sync({ fullScan: true });
  expect(pass.status).toBe("pulled");
  expect(disk.files.has(local)).toBe(false);
  expect(pass.pushedChanges).toEqual([]);
  expect(preview.push).toEqual([]);
});

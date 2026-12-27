import { describe, expect, it } from "vitest";
import { SyncEngine, type SyncEngineOptions } from "../src/sync";
import type { SyncState } from "../src/types";
import { FakeServer, FakeStore, FakeVault } from "./fakes";
import { released } from "./fixtures/sync-state-1.1.8";

const path = "note.md";
const original = "one\ntwo\nthree\nfour\nfive\n";
const here = "ONE\ntwo\nthree\nfour\nfive\n";
const there = "one\ntwo\nthree\nfour\nFIVE\n";
const both = "ONE\ntwo\nthree\nfour\nFIVE\n";

async function upgrade(saved: SyncState) {
  const api = new FakeServer();
  const vault = new FakeVault();
  const store = new FakeStore();
  store.state = structuredClone(saved);
  const { lastSyncedHead, files } = released.pushed;
  api.blobs.set(files[path].h, new TextEncoder().encode(original));
  await api.commit({
    v: 1, id: lastSyncedHead, parent: null, files, device: "writer", createdAt: "2026-01-01T00:00:00Z",
  }, null);
  const device = (options: Partial<SyncEngineOptions> = {}) => new SyncEngine({
    api, vault, store, deviceName: "phone", protectPercent: 100, ...options,
  });
  function head() {
    const manifest = api.manifests.get(api.head!)!;
    if (manifest.v !== 1) throw new Error("expected plaintext");
    return manifest.files;
  }
  return { device, api, vault, store, head };
}

describe.each(["pushed", "pulled"] as const)("upgrade after 1.1.8 %s", source => {
  it.each([
    ["local edit", here, original, here],
    ["remote edit", original, there, there],
    ["independent edits", here, there, both],
    ["local deletion", null, original, null],
  ] as const)("preserves %s on disk and at the published head", async (_, local, remote, expected) => {
    const saved = released[source];
    const { device, api, vault, store, head } = await upgrade(saved);
    if (local !== null) vault.set(path, local, saved.inventory[path].mtime + 1);
    if (remote !== original) await api.seedRemoteCommit({ [path]: remote });
    const engine = device();
    const preview = await engine.preview();
    if (remote === original) expect(api.manifestFetches).toEqual([]);
    const pass = await engine.sync();
    expect(pass.conflicts).toEqual([]);
    expect(pass.conflictDetails).toEqual([]);
    expect([...vault.files.keys()]).toEqual(expected === null ? [] : [path]);
    expect(Object.keys(head())).toEqual(expected === null ? [] : [path]);
    if (expected !== null) {
      expect(vault.text(path)).toBe(expected);
      expect(new TextDecoder().decode(api.blobs.get(head()[path].h))).toBe(expected);
    }
    expect(store.state).toMatchObject({ lastSyncedHead: api.head, files: head(), remoteOnly: [] });
    expect(preview.pull).toEqual(remote === original ? [] :
      [{ path, action: local === original ? "write" : "merge" }]);
    expect(preview.push).toEqual(local === original ? [] :
      [{ path, action: local === null ? "delete" : "update" }]);
  });
});

describe("upgrading the tracked set", () => {
  it.each(["excluded", "oversized"])("keeps an %s path out of the interrupted plan", async kind => {
    const { device, api, vault, store, head } = await upgrade(released.pushed);
    vault.set(path, original);
    await api.seedRemoteCommit({ [path]: there, "a.md": "new" });
    const options = kind === "excluded" ? { excludes: [path] } : { maxBlobBytes: 16 };
    api.beforeGetBlob = () => { throw new Error("offline"); };
    await expect(device(options).sync()).rejects.toThrow("offline");
    expect(store.state?.remoteOnly).toEqual([path]);
    api.beforeGetBlob = null;
    await device(options).sync();
    expect(store.state?.remoteOnly).toEqual([path]);
    expect(vault.text(path)).toBe(original);
    expect(new TextDecoder().decode(api.blobs.get(head()[path].h))).toBe(there);
  });

  it("trusts matching local bytes even over a contradictory inventory when the peer deletes", async () => {
    const listed = { ...released.pushed.inventory[path], h: "0".repeat(64) };
    const { device, api, vault, head } = await upgrade({ ...released.pushed, inventory: { [path]: listed } });
    vault.set(path, original);
    await api.seedRemoteCommit({});
    const engine = device();
    expect((await engine.preview()).pull).toEqual([{ path, action: "delete" }]);
    expect((await engine.forcePullSummary()).park).toEqual([]);
    await engine.sync();
    expect(vault.files.has(path)).toBe(false);
    expect(head()).toEqual({});
  });

  it("keeps the same classification in the force-pull journal", async () => {
    const { device, api, vault, store } = await upgrade(released.limited);
    vault.set(path, original);
    await api.seedRemoteCommit({ [path]: there });
    vault.beforeRead = (_, count) => {
      if (count === 2) throw new Error("stopped");
    };
    await expect(device().forcePull()).rejects.toThrow("stopped");
    expect(store.state?.remoteOnly).toEqual([]);
    expect(store.state?.pendingPull).toHaveLength(1);
    vault.beforeRead = null;
    await device().sync();
    expect(vault.text(path)).toBe(there);
  });

  it("retains a never-downloaded path across upgrade and later scope widening", async () => {
    const { device, vault, store, head } = await upgrade(released.limited);
    vault.set("daily/a.md", "publish this");
    await device({ onlyPaths: ["daily/**"] }).sync();
    expect(store.state?.remoteOnly).toEqual([path]);
    expect(vault.files.has(path)).toBe(false);
    expect(head()[path]).toEqual(released.pushed.files[path]);
    const wider = device();
    expect((await wider.preview()).push).toEqual([]);
    await wider.sync();
    expect(vault.text(path)).toBe(original);
    expect(head()[path]).toEqual(released.pushed.files[path]);
    expect(store.state?.remoteOnly).toEqual([]);
  });

  it("uses presence without inventory, and retains that decision if the first pull is interrupted", async () => {
    const { device, vault, api, store, head } = await upgrade(released.pullOnly);
    vault.set(path, here);
    await api.seedRemoteCommit({ [path]: original, "a.md": "waiting" });
    api.beforeGetBlob = () => { throw new Error("offline"); };
    await expect(device({ lanes: 1 }).sync()).rejects.toThrow("offline");
    expect(store.state?.remoteOnly).toEqual([]);
    vault.delete(path);
    api.beforeGetBlob = null;
    await device().sync();
    expect(vault.text("a.md")).toBe("waiting");
    expect(head()[path]).toBeUndefined();
  });

  it("uses the ancestor for a present edit when there is no inventory", async () => {
    const { device, vault, api, head } = await upgrade(released.pullOnly);
    vault.set(path, here);
    await api.seedRemoteCommit({ [path]: there });
    await device().sync();
    expect(vault.text(path)).toBe(both);
    expect(new TextDecoder().decode(api.blobs.get(head()[path].h))).toBe(both);
  });

  it("restores a missing file without inventory once, then propagates an actual deletion", async () => {
    const { device, vault, store, head } = await upgrade(released.pullOnly);
    await device().sync();
    expect(vault.text(path)).toBe(original);
    expect(store.state?.remoteOnly).toEqual([]);
    vault.delete(path);
    await device().sync();
    expect(head()).toEqual({});
  });

  it("upgrades even a quiet pull-only pass and saves the actual manifest, not the disk mtime", async () => {
    const { device, vault, store } = await upgrade(released.pulled);
    vault.set(path, original);
    const pass = await device({ mode: "pull-only" }).sync();
    expect(pass.status).toBe("unchanged");
    expect(store.state?.files).toEqual(released.pushed.files);
    expect(store.state?.remoteOnly).toEqual([]);
    vault.delete(path);
    await device().sync();
    expect(vault.files.has(path)).toBe(false);
  });
});

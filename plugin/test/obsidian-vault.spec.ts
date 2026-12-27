import { SyncEngine } from "../src/sync";
import { FakeServer, FakeStore } from "./fakes";
import { describe, expect, it } from "vitest";
import { ObsidianVault } from "../src/obsidian-vault";

type Entry =
  | { type: "file"; bytes: Uint8Array; mtime: number }
  | { type: "folder" };

class FakeDataAdapter {
  readonly entries = new Map<string, Entry>([["", { type: "folder" }]]);
  readonly systemTrash: string[] = [];
  readonly localTrash: string[] = [];
  systemTrashAvailable = true;
  readonly statCalls: string[] = [];
  readonly listCalls: string[] = [];
  readonly rmdirCalls: Array<{ path: string; recursive: boolean }> = [];

  addFile(path: string, text: string, mtime = 1): void {
    this.entries.set(path, { type: "file", bytes: new TextEncoder().encode(text), mtime });
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      this.entries.set(parts.slice(0, i).join("/"), { type: "folder" });
    }
  }

  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    this.listCalls.push(path);
    const prefix = path === "" ? "" : `${path}/`;
    const files: string[] = [];
    const folders = new Set<string>();
    for (const [candidate, entry] of this.entries) {
      if (candidate === path || !candidate.startsWith(prefix)) continue;
      const rest = candidate.slice(prefix.length);
      if (rest.includes("/")) {
        folders.add(`${prefix}${rest.split("/")[0]}`);
      } else if (entry.type === "file") {
        files.push(candidate);
      } else {
        folders.add(candidate);
      }
    }
    return { files: files.sort(), folders: [...folders].sort() };
  }

  async stat(path: string): Promise<{ type: "file" | "folder"; ctime: number; mtime: number; size: number } | null> {
    this.statCalls.push(path);
    const entry = this.entries.get(path);
    if (entry === undefined) return null;
    if (entry.type === "folder") return { type: "folder", ctime: 0, mtime: 0, size: 0 };
    return { type: "file", ctime: 0, mtime: entry.mtime, size: entry.bytes.byteLength };
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const entry = this.entries.get(path);
    if (entry?.type !== "file") throw new Error(`not a file: ${path}`);
    return entry.bytes.slice().buffer;
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    const existing = this.entries.get(path);
    if (existing?.type === "folder") throw new Error(`not a file: ${path}`);
    this.entries.set(path, { type: "file", bytes: new Uint8Array(data.slice(0)), mtime: 2 });
  }

  async mkdir(path: string): Promise<void> {
    if (this.entries.has(path)) throw new Error(`already exists: ${path}`);
    this.entries.set(path, { type: "folder" });
  }

  // Some versions only support recursive deletion. Exercise that refusal explicitly.
  nonRecursiveRmdirWorks = true;

  async rmdir(path: string, recursive: boolean): Promise<void> {
    this.rmdirCalls.push({ path, recursive });
    const entry = this.entries.get(path);
    if (entry?.type !== "folder") throw new Error(`not a folder: ${path}`);
    if (!recursive && !this.nonRecursiveRmdirWorks) {
      throw new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`);
    }
    const prefix = `${path}/`;
    const inside = [...this.entries.keys()].filter((p) => p.startsWith(prefix));
    if (!recursive && inside.length > 0) throw new Error(`directory not empty: ${path}`);
    for (const p of inside) this.entries.delete(p);
    this.entries.delete(path);
  }

  async trashSystem(path: string): Promise<boolean> {
    if (!this.systemTrashAvailable) return false;
    this.systemTrash.push(path);
    this.entries.delete(path);
    return true;
  }

  async trashLocal(path: string): Promise<void> {
    this.localTrash.push(path);
    this.entries.delete(path);
  }
}

function vault(adapter: FakeDataAdapter, lanes = 4): ObsidianVault {
  return new ObsidianVault({ vault: { adapter } } as never, lanes);
}

describe("ObsidianVault DataAdapter bridge", () => {
  it("recursively lists ordinary and hidden config files", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile("note.md", "note", 10);
    adapter.addFile(".obsidian/app.json", "{}", 20);
    adapter.addFile(".obsidian/plugins/other/data.json", "secret", 30);

    await expect(vault(adapter).list()).resolves.toEqual([
      { path: ".obsidian/app.json", size: 2, mtime: 20 },
      { path: ".obsidian/plugins/other/data.json", size: 6, mtime: 30 },
      { path: "note.md", size: 4, mtime: 10 },
    ]);
    expect(adapter.statCalls).toEqual([
      expect.stringMatching(/\.json$|\.md$/),
      expect.stringMatching(/\.json$|\.md$/),
      expect.stringMatching(/\.json$|\.md$/),
    ]);
    expect(adapter.statCalls).not.toContain(".obsidian");
    expect(adapter.statCalls).not.toContain(".obsidian/plugins");
  });

  it("keeps deterministic output under shuffled bounded adapter completion", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile("z/slow.md", "slow", 30);
    adapter.addFile("a/fast.md", "fast", 10);
    adapter.addFile("m/mid.md", "mid", 20);
    let active = 0;
    let peak = 0;
    const originalList = adapter.list.bind(adapter);
    adapter.list = async (path) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, path === "z" ? 8 : 1));
      try {
        return await originalList(path);
      } finally {
        active--;
      }
    };

    await expect(vault(adapter, 2).list()).resolves.toEqual([
      { path: "a/fast.md", size: 4, mtime: 10 },
      { path: "m/mid.md", size: 3, mtime: 20 },
      { path: "z/slow.md", size: 4, mtime: 30 },
    ]);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("propagates a stat failure only after in-flight lanes settle and starts no straggler", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile("a.md", "a");
    adapter.addFile("b.md", "b");
    adapter.addFile("c.md", "c");
    const started: string[] = [];
    let active = 0;
    const originalStat = adapter.stat.bind(adapter);
    adapter.stat = async (path) => {
      started.push(path);
      active++;
      try {
        await new Promise((resolve) => setTimeout(resolve, path === "a.md" ? 1 : 8));
        if (path === "a.md") throw new Error("stat failed");
        return await originalStat(path);
      } finally {
        active--;
      }
    };

    await expect(vault(adapter, 2).list()).rejects.toThrow(/stat failed/);
    expect(active).toBe(0);
    expect(started).toEqual(["a.md", "b.md"]);
  });

  it("creates parents, writes, reads, and trashes through the adapter", async () => {
    const adapter = new FakeDataAdapter();
    const bridge = vault(adapter);
    await bridge.write(".obsidian/plugins/theme/data.json", new TextEncoder().encode("ok"));
    await expect(bridge.read(".obsidian/plugins/theme/data.json")).resolves.toEqual(
      new TextEncoder().encode("ok")
    );
    expect(adapter.entries.get(".obsidian/plugins/theme")).toEqual({ type: "folder" });
    await bridge.remove(".obsidian/plugins/theme/data.json");
    expect(adapter.systemTrash).toEqual([".obsidian/plugins/theme/data.json"]);
  });

  it("falls back to local trash only when system trash reports unavailable", async () => {
    const adapter = new FakeDataAdapter();
    adapter.systemTrashAvailable = false;
    adapter.addFile("note.md", "note");
    await vault(adapter).remove("note.md");
    expect(adapter.localTrash).toEqual(["note.md"]);
  });

  it("fails loudly when a parent segment is a file", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile(".obsidian", "not a folder");
    await expect(vault(adapter).write(".obsidian/app.json", new Uint8Array([1])))
      .rejects.toThrow(/not a folder/);
  });
});

// The listing and the empty-only operation both protect unscanned content.
describe("ObsidianVault.removeFolderIfEmpty", () => {
  /** A folder chain holding no file at all — what a moved-away subtree leaves behind. */
  const emptyFolder = (path: string): FakeDataAdapter => {
    const adapter = new FakeDataAdapter();
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      adapter.entries.set(parts.slice(0, i).join("/"), { type: "folder" });
    }
    return adapter;
  };

  it("removes a folder without recursing, where the platform allows that", async () => {
    const adapter = emptyFolder("a/b");
    await expect(vault(adapter).removeFolderIfEmpty("a/b")).resolves.toBe(true);
    // The safe call is tried first and, where it works, is the only one made.
    expect(adapter.rmdirCalls).toEqual([{ path: "a/b", recursive: false }]);
    expect(adapter.entries.has("a/b")).toBe(false);
  });

  it("leaves the folder when the platform lacks empty-only removal", async () => {
    const adapter = emptyFolder("a/b");
    adapter.nonRecursiveRmdirWorks = false;
    await expect(vault(adapter).removeFolderIfEmpty("a/b")).resolves.toBe(false);
    expect(adapter.rmdirCalls).toEqual([{ path: "a/b", recursive: false }]);
    expect(adapter.entries.has("a/b")).toBe(true);
  });

  it("never recurses after an empty listing", async () => {
    const adapter = emptyFolder("a/b");
    const originalList = adapter.list.bind(adapter);
    let listCount = 0;
    adapter.list = async (path) => {
      const result = await originalList(path);
      if (++listCount === 1) adapter.addFile("a/b/appeared.md", "written mid-removal");
      return result;
    };

    await expect(vault(adapter).removeFolderIfEmpty("a/b")).resolves.toBe(false);
    expect(adapter.rmdirCalls).toEqual([{ path: "a/b", recursive: false }]);
    expect(adapter.entries.has("a/b/appeared.md")).toBe(true);
  });

  it("keeps a folder that still holds a file", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile("a/b/excluded.png", "binary");
    await expect(vault(adapter).removeFolderIfEmpty("a/b")).resolves.toBe(false);
    expect(adapter.rmdirCalls).toEqual([]);
  });

  it("keeps a folder that still holds a subfolder", async () => {
    const adapter = emptyFolder("a/b/c");
    await expect(vault(adapter).removeFolderIfEmpty("a/b")).resolves.toBe(false);
    expect(adapter.rmdirCalls).toEqual([]);
  });

  it("reports no removal for a path that is already gone, or is a file", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile("a/note.md", "note");
    await expect(vault(adapter).removeFolderIfEmpty("a/gone")).resolves.toBe(false);
    await expect(vault(adapter).removeFolderIfEmpty("a/note.md")).resolves.toBe(false);
    expect(adapter.rmdirCalls).toEqual([]);
  });

  it("counts a folder another actor removed first as removed", async () => {
    const adapter = emptyFolder("a/b");
    adapter.rmdir = async (path) => {
      adapter.entries.delete(path);
      throw new Error("ENOENT");
    };
    await expect(vault(adapter).removeFolderIfEmpty("a/b")).resolves.toBe(true);
  });

  it("keeps a folder something appeared inside between the listing and the rmdir", async () => {
    const adapter = emptyFolder("a/b");
    adapter.rmdir = async (path) => {
      adapter.addFile(`${path}/raced.md`, "raced");
      throw new Error("ENOTEMPTY");
    };
    await expect(vault(adapter).removeFolderIfEmpty("a/b")).resolves.toBe(false);
    expect(adapter.entries.has("a/b/raced.md")).toBe(true);
  });

  it("propagates an rmdir failure that is neither race", async () => {
    const adapter = emptyFolder("a/b");
    adapter.rmdir = async (path) => {
      adapter.entries.set(path, { type: "file", bytes: new Uint8Array(), mtime: 1 });
      throw new Error("EPERM");
    };
    await expect(vault(adapter).removeFolderIfEmpty("a/b")).rejects.toThrow(/EPERM/);
  });

  // A folder still standing *empty* after a failed rmdir is neither race: the rmdir itself
  // failed, and reading it as "something appeared" strands the folder with no retry to come.
  it("propagates an rmdir failure that left the folder standing empty", async () => {
    const adapter = emptyFolder("a/b");
    adapter.rmdir = async () => {
      throw new Error("EPERM");
    };
    await expect(vault(adapter).removeFolderIfEmpty("a/b")).rejects.toThrow(/EPERM/);
    expect(adapter.entries.has("a/b")).toBe(true);
  });
});

describe("ObsidianVault.emptyFolders", () => {
  const addFolder = (adapter: FakeDataAdapter, path: string): void => {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      adapter.entries.set(parts.slice(0, i).join("/"), { type: "folder" });
    }
  };

  it("names every level of a file-free chain, deepest first", async () => {
    // The skeleton a pulled tree move leaves behind. `removeFolderIfEmpty` is leaf-only, so
    // naming only `a` would remove nothing at all.
    const adapter = new FakeDataAdapter();
    addFolder(adapter, "a/b/c");

    await expect(vault(adapter).emptyFolders()).resolves.toEqual(["a/b/c", "a/b", "a"]);
  });

  it("never names the vault root, and finds nothing in a vault of files", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile("note.md", "note");

    await expect(vault(adapter).emptyFolders()).resolves.toEqual([]);
  });

  it("keeps a folder holding a file, however deep the file is", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile("a/b/c/note.md", "note");

    await expect(vault(adapter).emptyFolders()).resolves.toEqual([]);
  });

  it("keeps ancestors of a file but names the empty branch beside it", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile("a/keep/note.md", "note");
    addFolder(adapter, "a/gone/deeper");

    await expect(vault(adapter).emptyFolders()).resolves.toEqual(["a/gone/deeper", "a/gone"]);
  });

  it("counts an excluded file as content, so its folder is never named", async () => {
    // The command must not offer a folder holding an image nobody syncs. This is the same
    // property `removeFolderIfEmpty` enforces at removal time; here it keeps it off the list
    // the user is asked to confirm in the first place.
    const adapter = new FakeDataAdapter();
    addFolder(adapter, "a/attachments");
    adapter.addFile("a/attachments/photo.png", "binary");

    await expect(vault(adapter).emptyFolders()).resolves.toEqual([]);
  });

  it("names hidden and config folders too, leaving scope to the caller", async () => {
    const adapter = new FakeDataAdapter();
    addFolder(adapter, ".obsidian/plugins/other/cache");

    // The walk reports what is empty. Which of these the command may touch is a policy
    // question answered above it, not here.
    await expect(vault(adapter).emptyFolders()).resolves.toContain(
      ".obsidian/plugins/other/cache"
    );
  });

  it("costs directory listings only — never a stat", async () => {
    const adapter = new FakeDataAdapter();
    adapter.addFile("a/note.md", "note");
    addFolder(adapter, "b/c");

    await vault(adapter).emptyFolders();

    expect(adapter.statCalls).toEqual([]);
    expect(adapter.listCalls.sort()).toEqual(["", "a", "b", "b/c"]);
  });
});

it.each(["missing", "folder", "read race"])("replans a %s removal through the vault bridge", async change => {
  const adapter = new FakeDataAdapter();
  adapter.addFile("p.md", "original");
  const api = new FakeServer();
  const store = new FakeStore();
  const engine = new SyncEngine({
    vault: vault(adapter), api, store, deviceName: "phone", protectPercent: 1, maxBlobBytes: 1024,
    decideMassChange: async () => {
      if (change === "read race") {
        const read = adapter.readBinary.bind(adapter);
        adapter.readBinary = path => {
          adapter.entries.delete(path);
          return read(path);
        };
      } else if (change === "folder") adapter.entries.set("p.md", { type: "folder" });
      else adapter.entries.delete("p.md");
      return "apply-remote";
    },
  });
  await engine.sync();
  await api.seedRemoteCommit({});
  await engine.sync();
  expect(store.state?.lastSyncedHead).toBe(api.head);
  expect(adapter.systemTrash).toEqual([]);
  if (change === "folder") expect(adapter.entries.get("p.md")).toEqual({ type: "folder" });
});

it("recovers a completed lane from the active plugin folder after a restart", async () => {
  const adapter = new FakeDataAdapter();
  const config = ".custom/plugins/cloudflare-rdo-sync/";
  const read = async (path: string) => new TextDecoder().decode(await adapter.readBinary(path));
  Object.assign(adapter, {
    read,
    write: async (path: string, data: string) => { adapter.addFile(path, data); },
    append: async (path: string, data: string) => { adapter.addFile(path, await read(path) + data); },
  });
  const api = new FakeServer();
  await api.seedRemoteCommit({ "a.md": "landed", "b.md": "waiting" });
  const store = new FakeStore();
  const restart = () => new SyncEngine({
    vault: new ObsidianVault({ vault: { adapter, configDir: ".custom" } } as never),
    api, store, lanes: 1, deviceName: "phone", maxBlobBytes: 1024,
  });
  const killed = new FakeStore();
  let log = "";
  api.beforeGetBlob = () => {
    if (!adapter.entries.has("a.md")) return;
    killed.state = structuredClone(store.state);
    const receipt = adapter.entries.get(config + "pull-progress.log");
    if (receipt?.type === "file") log = new TextDecoder().decode(receipt.bytes);
    throw new Error("killed");
  };
  await expect(restart().sync()).rejects.toThrow("killed");
  api.beforeGetBlob = null;
  expect(log).not.toBe("");
  expect(log).not.toContain("a.md");
  store.state = killed.state;
  // A torn final append for the next job cannot prove that job landed.
  adapter.addFile(config + "pull-progress.log", log + `${store.state?.pullId} 1 +`);
  adapter.entries.delete("a.md");
  await restart().sync();
  expect(adapter.entries.has("a.md")).toBe(false);
  expect(await read("b.md")).toBe("waiting");
  expect(Object.keys(store.state!.files)).toEqual(["b.md"]);
});

it.each(["before stat", "between levels"])("restarts a listing split by a move %s", async when => {
  const adapter = new FakeDataAdapter();
  adapter.addFile("D/k", "original");
  const engine = new SyncEngine({ vault: vault(adapter), api: new FakeServer(), store: new FakeStore(),
    deviceName: "phone", protectPercent: 100, maxBlobBytes: 1024 });
  await engine.sync();
  const list = adapter.list.bind(adapter);
  adapter.list = async path => {
    const result = await list(path);
    if (path === (when === "before stat" ? "D" : "")) {
      adapter.entries.delete("D/k");
      adapter.addFile("k", "original");
      adapter.list = list;
    }
    return result;
  };
  expect((await engine.sync()).pushedChanges.map(change => change.path)).toEqual(["D/k", "k"]);
});

it.each([true, false])("pulls a file onto a folder in one pass (with child: %s)", async child => {
  const adapter = new FakeDataAdapter();
  adapter.entries.set("D", { type: "folder" });
  if (child) adapter.addFile("D/k", "original");
  const api = new FakeServer();
  const engine = new SyncEngine({ vault: vault(adapter), api, store: new FakeStore(), lanes: 1,
    deviceName: "phone", protectPercent: 100, maxBlobBytes: 1024 });
  await engine.sync();
  const head = await api.seedRemoteCommit({ D: "original" });
  await engine.sync();
  expect(api.head).toBe(head);
  expect(new TextDecoder().decode(await adapter.readBinary("D"))).toBe("original");
  expect(adapter.entries.has("D/k")).toBe(false);
  expect(adapter.rmdirCalls).toEqual([{ path: "D", recursive: false }]);
});

it.each(["D", "D/k"])("recovers a transported edit when %s conflicts with its old folder shape", async destination => {
  const source = destination === "D" ? "D/k" : "D";
  const adapter = new FakeDataAdapter();
  const api = new FakeServer();
  const store = new FakeStore();
  const device = () => new SyncEngine({ vault: vault(adapter), api, store, lanes: 1,
    deviceName: "phone", protectPercent: 100, maxBlobBytes: 1024 });
  adapter.addFile(source, "original");
  await device().sync();
  await api.seedRemoteCommit({ [destination]: "original" });
  adapter.addFile(source, "edited");
  const write = adapter.writeBinary.bind(adapter);
  adapter.writeBinary = async (path, bytes) => {
    if (path === destination) throw new Error("interrupted");
    await write(path, bytes);
  };
  await expect(device().sync()).rejects.toThrow("interrupted");
  adapter.writeBinary = write;
  expect((await device().preview()).push).toEqual([{ path: destination, action: "update" }]);
  await device().sync();
  expect(new TextDecoder().decode(await adapter.readBinary(destination))).toBe("edited");
  expect((await vault(adapter).list()).map(item => item.path)).toEqual([destination]);
});

it("refuses to clear a blocking directory over an excluded child", async () => {
  const adapter = new FakeDataAdapter();
  const api = new FakeServer();
  const engine = new SyncEngine({ vault: vault(adapter), api, store: new FakeStore(), lanes: 1,
    excludes: ["D/private"], deviceName: "phone", protectPercent: 100, maxBlobBytes: 1024 });
  adapter.addFile("D/k", "original");
  adapter.addFile("D/private", "excluded");
  await engine.sync();
  await api.seedRemoteCommit({ D: "original" });
  await expect(engine.sync()).rejects.toThrow(/D/);
  expect(adapter.systemTrash).toEqual([]);
  expect(adapter.rmdirCalls).toEqual([]);
});

it.each(["original", "edited"])("clears a shared file blocker through the move destination first (%s)", async text => {
  const adapter = new FakeDataAdapter();
  const api = new FakeServer();
  const engine = new SyncEngine({ vault: vault(adapter), api, store: new FakeStore(), lanes: 1,
    deviceName: "phone", protectPercent: 100 });
  adapter.addFile("D", "original");
  await engine.sync();
  adapter.addFile("D", text);
  await api.seedRemoteCommit({ "D/a": "new", "D/z": "original" });
  await engine.sync();
  expect((await vault(adapter).list()).map(item => item.path)).toEqual(["D/a", "D/z"]);
  expect(new TextDecoder().decode(await adapter.readBinary("D/z"))).toBe(text);
  expect(new TextDecoder().decode(await adapter.readBinary("D/a"))).toBe("new");
});

it("clears the actual spelling of a file blocking a differently cased parent", async () => {
  const adapter = new FakeDataAdapter();
  const api = new FakeServer();
  const engine = new SyncEngine({ vault: vault(adapter), api, store: new FakeStore(),
    deviceName: "phone", protectPercent: 100 });
  adapter.addFile("D", "original");
  await engine.sync();
  adapter.addFile("D", "edited");
  await api.seedRemoteCommit({ "d/note": "original" });
  expect((await engine.preview()).push).toEqual([{ path: "d/note", action: "update" }]);
  await engine.sync();
  expect((await vault(adapter).list()).map(item => item.path)).toEqual(["d/note"]);
  expect(new TextDecoder().decode(await adapter.readBinary("d/note"))).toBe("edited");
});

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

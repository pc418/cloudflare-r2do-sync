// Security follow-up (2026-11-03), unit B: what a sync-token holder or a hostile server can
// make this device believe about its encryption change and its shared settings.
//
// Every test drives the real plugin through `onload()` against an HTTP-level fake server, and
// asserts only what survives: settings, what `saveData()` wrote, what was committed or written
// into the vault, and what the user was told.
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import LogSyncPlugin, { DEFAULT_SETTINGS, type Settings } from "../src/main";
import {
  VaultCrypto,
  generateMasterKey,
  generateVaultSalt,
  settingsAad,
} from "../src/crypto";
import { sha256Hex } from "../src/hash";
import { SyncEngine, type SyncPreview } from "../src/sync";
import { FakeServer, FakeStore, FakeVault } from "./fakes";
import { buildManifest, type FileEntry, type Manifest } from "../src/types";
import type { SettingsDoc } from "../src/settings-doc";
import { type FakeElement, LifecycleApp, Modal, Notice, TFolder, requestUrlMock } from "./obsidian-fake";

// --- environment ------------------------------------------------------------------------

function installGlobals(): void {
  let id = 1;
  const timer = () => id++;
  Object.assign(globalThis, {
    window: { setInterval: timer, clearInterval: () => {}, setTimeout: timer, clearTimeout: () => {} },
    document: { visibilityState: "visible" },
  });
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Bounded wait on a real signal; a pass runs WebCrypto on real macrotasks. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await flush();
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeEach(() => {
  installGlobals();
  Notice.shown.length = 0;
  Modal.shown.length = 0;
  requestUrlMock.impl = null;
  requestUrlMock.calls.length = 0;
});

// --- a server, over requestUrl ------------------------------------------------------------

interface Server {
  head: string | null;
  manifests: Map<string, Manifest>;
  blobs: Map<string, Uint8Array>;
  commits: Manifest[];
  /** What GET /api/settings answers; null is a 404. */
  settings: SettingsDoc | null;
  settingsPuts: SettingsDoc[];
  requests: string[];
  /** The server keeps the next commit but the answer never arrives. */
  loseCommitResponse?: boolean;
}

function serve(server: Server): Server {
  const json = (status: number, value: unknown) => ({
    status,
    text: JSON.stringify(value),
    json: value,
    headers: {},
  });
  const missing = () => json(404, { error: { code: "not_found", message: "none" } });
  requestUrlMock.impl = async (req) => {
    const r = req as { url: string; method?: string; body?: string | ArrayBuffer };
    const path = new URL(r.url).pathname;
    const method = r.method ?? "GET";
    server.requests.push(`${method} ${path}`);
    if (path === "/api/head") return json(200, { head: server.head });
    if (path === "/api/history" && server instanceof FakeServer) {
      const params = new URL(r.url).searchParams;
      const page = await server.getHistory(Number(params.get("limit")), { before: params.get("before") ?? undefined });
      return page ? json(200, page) : missing();
    }
    if (path === "/api/settings") {
      if (method === "PUT") {
        const doc = JSON.parse(r.body as string) as SettingsDoc;
        const current = server.settings?.rev ?? 0;
        if (doc.rev !== undefined && doc.rev !== current + 1) {
          return json(409, { error: { code: "stale_revision", message: "stale" }, rev: current });
        }
        server.settings = { ...doc, rev: current + 1 };
        server.settingsPuts.push(doc);
        return json(200, { rev: current + 1 });
      }
      return server.settings === null ? missing() : json(200, server.settings);
    }
    if (path.startsWith("/api/manifests/")) {
      const m = server.manifests.get(path.slice("/api/manifests/".length));
      return m === undefined ? missing() : json(200, m);
    }
    if (path === "/api/blobs/check") {
      const { hashes } = JSON.parse(r.body as string) as { hashes: string[] };
      return json(200, { missing: hashes.filter((h) => !server.blobs.has(h)) });
    }
    if (path.startsWith("/api/blobs/")) {
      const hash = path.slice("/api/blobs/".length);
      if (method === "PUT") {
        server.blobs.set(hash, new Uint8Array(r.body as ArrayBuffer));
        return json(200, {});
      }
      const bytes = server.blobs.get(hash);
      if (bytes === undefined) return missing();
      return { status: 200, text: "", json: null, headers: {}, arrayBuffer: bytes.slice().buffer };
    }
    if (path === "/api/commit") {
      const { manifest, expectedHead } = JSON.parse(r.body as string) as {
        manifest: Manifest;
        expectedHead: string | null;
      };
      if (expectedHead !== server.head) {
        return json(409, { error: { code: "stale_head", message: "stale" }, head: server.head });
      }
      server.manifests.set(manifest.id, manifest);
      server.commits.push(manifest);
      server.head = manifest.id;
      if (server.loseCommitResponse === true) {
        server.loseCommitResponse = false;
        return json(502, { error: { code: "bad_gateway", message: "upstream reset" } });
      }
      return json(200, { head: manifest.id });
    }
    throw new Error(`unexpected request ${method} ${path}`);
  };
  return server;
}

function newServer(over: Partial<Server> = {}): Server {
  return serve({
    head: null,
    manifests: new Map(),
    blobs: new Map(),
    commits: [],
    settings: null,
    settingsPuts: [],
    requests: [],
    ...over,
  });
}

// --- the plugin ---------------------------------------------------------------------------

const SERVER = "https://vault.example.workers.dev";
const SALT = "c2FsdHNhbHRzYWx0c2FsdA==";
const NOTE = "note.md";
const NOTE_BYTES = new TextEncoder().encode("the note's real content\n");

interface Persisted {
  settings: Partial<Settings>;
  state?: unknown;
  stateServerUrl?: string;
  sharedSettings?: unknown;
  pendingEncryptionTransition?: unknown;
}

/** A vault holding one real note, so a migration's convergence preflight has a file to see. */
function vaultWithNote(app: LifecycleApp): void {
  app.vault.adapter = {
    list: async (folder: string) => ({ files: folder === "" ? [NOTE] : [], folders: [] }),
    stat: async (path: string) =>
      path === NOTE ? { type: "file", size: NOTE_BYTES.byteLength, mtime: 1 } : null,
    readBinary: async () => NOTE_BYTES.slice().buffer,
  } as never;
}

function emptyVault(app: LifecycleApp): void {
  app.vault.adapter = {
    list: async () => ({ files: [], folders: [] }),
    stat: async () => null,
  } as never;
}

async function boot(
  data: Persisted,
  vault: (app: LifecycleApp) => void = vaultWithNote
): Promise<{ plugin: LogSyncPlugin; app: LifecycleApp }> {
  const app = new LifecycleApp();
  vault(app);
  const plugin = new LogSyncPlugin(app as never, {
    id: "cloudflare-rdo-sync",
    name: "R2DO Sync",
  } as never);
  (plugin as unknown as { persisted: unknown }).persisted = JSON.parse(JSON.stringify(data));
  await plugin.onload();
  return { plugin, app };
}

function saves(plugin: LogSyncPlugin): Persisted[] {
  return (plugin as unknown as { saves: Persisted[] }).saves;
}

/** What the next save writes, which is the only record that survives a reload. */
async function flushToDisk(plugin: LogSyncPlugin): Promise<Persisted> {
  await plugin.saveSettings();
  return saves(plugin).at(-1)!;
}

const baseSettings = (over: Partial<Settings> = {}): Partial<Settings> => ({
  ...DEFAULT_SETTINGS,
  serverUrl: SERVER,
  accessToken: "access-token",
  deviceName: "laptop",
  firstSyncAcknowledged: true,
  syncOnStartup: false,
  retryAttempts: 0,
  ...over,
});

// --- B1: encryption change completion evidence --------------------------------------------

/** The note as an encrypted snapshot entry under `crypto`, with its ciphertext blob. */
async function encryptedEntry(crypto: VaultCrypto): Promise<{ entry: FileEntry; blob: Uint8Array }> {
  const h = await sha256Hex(NOTE_BYTES);
  const blob = await crypto.encryptBlob(h, NOTE_BYTES);
  return { entry: { h, size: NOTE_BYTES.byteLength, mtime: 1, c: await sha256Hex(blob) }, blob };
}

async function snapshot(
  crypto: VaultCrypto | null,
  id: string,
  parent: string | null,
  files: Record<string, FileEntry>
): Promise<Manifest> {
  const blobs = [...new Set(Object.values(files).map((e) => e.c ?? e.h))];
  return buildManifest({
    crypto,
    parent,
    files,
    blobs,
    id,
    device: "laptop",
    createdAt: "2026-11-03T10:00:00.000Z",
  });
}

const SOURCE = "01SOURCE0000000000000000AA";
const CHILD = "01CHILD00000000000000000AA";

interface Rekey {
  oldKey: string;
  newKey: string;
  oldCrypto: VaultCrypto;
  newCrypto: VaultCrypto;
  source: Manifest;
  sourceFiles: Record<string, FileEntry>;
  server: Server;
  data: Persisted;
}

/**
 * A device synced at SOURCE under `oldKey`, with a persisted pending change to `target` — the
 * state a process killed during the migration leaves on disk.
 */
async function interrupted(target: "rekey" | "plaintext"): Promise<Rekey> {
  const oldKey = generateMasterKey();
  const newKey = generateMasterKey();
  const oldCrypto = await VaultCrypto.fromText(oldKey);
  const newCrypto = await VaultCrypto.fromText(newKey);
  const { entry, blob } = await encryptedEntry(oldCrypto);
  const sourceFiles = { [NOTE]: entry };
  const source = await snapshot(oldCrypto, SOURCE, null, sourceFiles);
  const server = newServer({
    head: SOURCE,
    manifests: new Map([[SOURCE, source]]),
    blobs: new Map([[entry.c!, blob]]),
  });
  const pending =
    target === "rekey"
      ? { mode: "encrypted", key: newKey, backedUp: true, vaultSalt: SALT }
      : { mode: "plaintext", key: "", backedUp: true, vaultSalt: "" };
  const data: Persisted = {
    settings: baseSettings({
      encryptionMode: "encrypted",
      masterKey: oldKey,
      masterKeyBackedUp: true,
      vaultSalt: SALT,
      syncSettings: false,
    }),
    state: { lastSyncedHead: SOURCE, files: sourceFiles, keyId: oldCrypto.keyId, lines: {} },
    stateServerUrl: SERVER,
    pendingEncryptionTransition: pending,
  };
  return { oldKey, newKey, oldCrypto, newCrypto, source, sourceFiles, server, data };
}

/** The same snapshot under a different clear keyId, which no AAD-bound envelope survives. */
function relabel(manifest: Manifest, keyId: string): Manifest {
  if (manifest.v === 1) throw new Error("a plaintext snapshot has no keyId to relabel");
  return { ...manifest, keyId };
}

/** Puts `head` on the server as its head. */
function publish(server: Server, head: Manifest): void {
  server.manifests.set(head.id, head);
  server.head = head.id;
}

const commitsAttempted = (server: Server) =>
  server.requests.filter((r) => r === "POST /api/commit").length;

describe("B1: an interrupted encryption change resumes only on proof", () => {
  it("refuses a head whose clear keyId claims the new key but does not authenticate under it", async () => {
    const r = await interrupted("rekey");
    // Ciphertext a key-less token holder can lift from history, under a header naming the new
    // key and the right parent. Only the AAD can tell.
    const forged = relabel(await snapshot(r.oldCrypto, CHILD, SOURCE, r.sourceFiles), r.newCrypto.keyId);
    publish(r.server, forged);

    const { plugin } = await boot(r.data);

    expect(plugin.settings.masterKey).toBe(r.oldKey);
    expect(plugin.settings.encryptionMode).toBe("encrypted");
    const saved = await flushToDisk(plugin);
    expect(saved.settings.masterKey).toBe(r.oldKey);
    expect(saved.pendingEncryptionTransition).toEqual(r.data.pendingEncryptionTransition);
    expect(saved.state).toEqual(r.data.state);
    expect(commitsAttempted(r.server)).toBe(0);
    expect(Notice.shown.some((n) => /could not confirm that the interrupted encryption change/.test(n))).toBe(true);
  });

  it("keeps the change when a real migration commit is relabelled to claim the old key", async () => {
    const r = await interrupted("rekey");
    // The migration did land, but the server relabels it as the old key. Read as "not
    // started", the retry fails its head check and used to drop the pending change — and with
    // it the only copy of the new key on this device.
    const landed = await snapshot(r.newCrypto, CHILD, SOURCE, {
      [NOTE]: (await encryptedEntry(r.newCrypto)).entry,
    });
    publish(r.server, relabel(landed, r.oldCrypto.keyId));

    const { plugin } = await boot(r.data);

    const saved = await flushToDisk(plugin);
    expect(saved.settings.masterKey).toBe(r.oldKey);
    expect(saved.pendingEncryptionTransition).toEqual(r.data.pendingEncryptionTransition);
    expect(commitsAttempted(r.server)).toBe(0);
  });

  it("refuses a plaintext child that does not carry exactly the source's content", async () => {
    const r = await interrupted("plaintext");
    // Anyone with the sync token can commit a v1 child naming SOURCE. A clear v1 is no proof
    // that this device's own disable-encryption change published it.
    const other = new TextEncoder().encode("planted\n");
    publish(
      r.server,
      await snapshot(null, CHILD, SOURCE, {
        "planted.md": { h: await sha256Hex(other), size: other.byteLength, mtime: 1 },
      })
    );

    const { plugin } = await boot(r.data);

    expect(plugin.settings.encryptionMode).toBe("encrypted");
    const saved = await flushToDisk(plugin);
    expect(saved.settings.masterKey).toBe(r.oldKey);
    expect(saved.pendingEncryptionTransition).toEqual(r.data.pendingEncryptionTransition);
  });

  it("completes when the head is the migration's own authenticated child (crash after commit)", async () => {
    const r = await interrupted("rekey");
    publish(
      r.server,
      await snapshot(r.newCrypto, CHILD, SOURCE, { [NOTE]: (await encryptedEntry(r.newCrypto)).entry })
    );

    const { plugin } = await boot(r.data);

    expect(plugin.settings.masterKey).toBe(r.newKey);
    const saved = await flushToDisk(plugin);
    expect(saved.settings.masterKey).toBe(r.newKey);
    expect(saved.pendingEncryptionTransition).toBeNull();
    expect(saved.state).toMatchObject({
      lastSyncedHead: CHILD, keyId: r.newCrypto.keyId,
      files: { [NOTE]: (await encryptedEntry(r.newCrypto)).entry },
    });
  });

  it("recovers a landed plaintext migration after accepting another local case spelling", async () => {
    const r = await interrupted("plaintext");
    const vault = new FakeVault();
    vault.set("Note.md", NOTE_BYTES);
    const api = new FakeServer();
    api.manifests = r.server.manifests;
    api.blobs = r.server.blobs;
    api.head = SOURCE;
    const store = new FakeStore();
    const engine = new SyncEngine({
      vault, api, store, crypto: r.oldCrypto, deviceName: "phone", excludes: [], maxBlobBytes: 1024,
    });
    await engine.sync();
    // Crash between the successful CAS and the local save: reboot with the source state.
    r.data.state = store.state;
    r.server.head = (await engine.migrateEncryption(null)).head;
    const edited = new TextEncoder().encode("edited before recovery\n");
    const { plugin } = await boot(r.data, app => {
      const disk = new Map<string, Uint8Array>([["Note.md", edited]]);
      app.vault.adapter = {
        list: async () => ({ files: [...disk.keys()], folders: [] }),
        stat: async (path: string) => disk.has(path) ? { type: "file", size: disk.get(path)!.length, mtime: 2 } : null,
        readBinary: async (path: string) => disk.get(path)!.slice().buffer,
        writeBinary: async (path: string, data: ArrayBuffer) => { disk.set(path, new Uint8Array(data)); },
      };
    });
    expect(plugin.settings.encryptionMode).toBe("plaintext");
    expect((await flushToDisk(plugin)).pendingEncryptionTransition).toBeNull();
    expect(commitsAttempted(r.server)).toBe(0);
    await plugin.syncNow();
    const published = r.server.commits[0];
    expect(published?.v === 1 && Object.keys(published.files)).toEqual([NOTE]);
    expect(published.v === 1 && published.files[NOTE].h).toBe(await sha256Hex(edited));
    expect(plugin.lastConflicts).toEqual([]);
  });

  it("completes a plaintext change whose child carries exactly the source's content", async () => {
    const r = await interrupted("plaintext");
    const { h, size, mtime } = r.sourceFiles[NOTE];
    publish(r.server, await snapshot(null, CHILD, SOURCE, { [NOTE]: { h, size, mtime } }));

    const { plugin } = await boot(r.data);

    expect(plugin.settings.encryptionMode).toBe("plaintext");
    expect(plugin.settings.masterKey).toBe("");
    expect((await flushToDisk(plugin)).pendingEncryptionTransition).toBeNull();
  });

  /**
   * The plaintext migration committed CHILD and saved its own state, then the process died before
   * the pending change was cleared. That record names CHILD, but what the server answers for
   * CHILD is still only the server's word.
   */
  async function committedPlaintext(
    served: (recorded: Record<string, FileEntry>) => Promise<Record<string, FileEntry>>
  ) {
    const r = await interrupted("plaintext");
    const { h, size, mtime } = r.sourceFiles[NOTE];
    const recorded = { [NOTE]: { h, size, mtime } };
    r.data.state = { lastSyncedHead: CHILD, files: recorded, keyId: null, lines: {} };
    publish(r.server, await snapshot(null, CHILD, SOURCE, await served(recorded)));
    return r;
  }

  it.each([
    [
      "a different",
      async () => {
        const other = new TextEncoder().encode("planted\n");
        return { "planted.md": { h: await sha256Hex(other), size: other.byteLength, mtime: 1 } };
      },
    ],
    ["an empty", async () => ({})],
  ] as const)("does not complete when the recorded plaintext head is served with %s map", async (_label, map) => {
    const r = await committedPlaintext(map);

    const { plugin } = await boot(r.data);

    expect(plugin.settings.encryptionMode).toBe("encrypted");
    const saved = await flushToDisk(plugin);
    expect(saved.settings.masterKey).toBe(r.oldKey);
    expect(saved.pendingEncryptionTransition).toEqual(r.data.pendingEncryptionTransition);
    expect(commitsAttempted(r.server)).toBe(0);
  });

  it("completes when the recorded plaintext head is served with the map this device committed", async () => {
    const r = await committedPlaintext(async (recorded) => recorded);

    const { plugin } = await boot(r.data);

    expect(plugin.settings.encryptionMode).toBe("plaintext");
    expect(plugin.settings.masterKey).toBe("");
    const saved = await flushToDisk(plugin);
    expect(saved.pendingEncryptionTransition).toBeNull();
    // The record is the target's own, so it is kept as the merge base rather than dropped.
    expect(saved.state).toEqual(r.data.state);
  });

  it("re-runs a migration interrupted before its commit, after a reload", async () => {
    const r = await interrupted("rekey");

    const { plugin } = await boot(r.data);
    await until(() => plugin.settings.masterKey === r.newKey, "the resumed migration to finish");

    expect(r.server.commits).toHaveLength(1);
    const committed = r.server.commits[0];
    expect(committed.v).toBe(3);
    expect(committed.parent).toBe(SOURCE);
    expect(committed.v === 3 && committed.keyId).toBe(r.newCrypto.keyId);
    expect((await flushToDisk(plugin)).pendingEncryptionTransition).toBeNull();
  });

  it("still disables encryption when the user asks, migrating the vault to plaintext", async () => {
    const r = await interrupted("plaintext");
    delete r.data.pendingEncryptionTransition;
    const { plugin } = await boot(r.data);

    plugin.requestEncryptionTarget("plaintext", "", "");
    await until(() => plugin.settings.encryptionMode === "plaintext", "the plaintext migration");

    expect(plugin.settings.masterKey).toBe("");
    expect(r.server.commits).toHaveLength(1);
    const committed = r.server.commits[0];
    expect(committed.v).toBe(1);
    expect(committed.parent).toBe(SOURCE);
    expect(committed.v === 1 && Object.keys(committed.files)).toEqual([NOTE]);
    expect((await flushToDisk(plugin)).pendingEncryptionTransition).toBeNull();
  });

  it("finishes a key change whose commit landed although its response was lost", async () => {
    const r = await interrupted("rekey");
    delete r.data.pendingEncryptionTransition;
    const { plugin } = await boot(r.data);
    r.server.loseCommitResponse = true;

    plugin.requestEncryptionTarget("encrypted", r.newKey, SALT);
    const backup = Modal.shown.at(-1) as unknown as { opts: { onSaved: () => Promise<void> } };
    await backup.opts.onSaved();

    // The remote is under the new key now; keeping the old one would strand this device.
    expect(r.server.commits).toHaveLength(1);
    expect(plugin.settings.masterKey).toBe(r.newKey);
    expect((await flushToDisk(plugin)).pendingEncryptionTransition).toBeNull();
  });

  it("cancels a key change that failed before anything was committed", async () => {
    const r = await interrupted("rekey");
    delete r.data.pendingEncryptionTransition;
    // The vault on disk is not the snapshot it last synced, so the preflight refuses.
    const { plugin } = await boot(r.data, (app) => {
      vaultWithNote(app);
      (app.vault.adapter as { readBinary: unknown }).readBinary = async () =>
        new TextEncoder().encode("edited since\n").buffer;
    });

    plugin.requestEncryptionTarget("encrypted", r.newKey, SALT);
    const backup = Modal.shown.at(-1) as unknown as { opts: { onSaved: () => Promise<void> } };
    await expect(backup.opts.onSaved()).rejects.toThrow(/sync under the current encryption mode first/);

    expect(r.server.commits).toHaveLength(0);
    expect(plugin.settings.masterKey).toBe(r.oldKey);
    expect((await flushToDisk(plugin)).pendingEncryptionTransition).toBeNull();
  });

  it("a device with no snapshot does not adopt a key on a forged clear keyId", async () => {
    const theirKey = generateMasterKey();
    const typedKey = generateMasterKey();
    const theirCrypto = await VaultCrypto.fromText(theirKey);
    const typedCrypto = await VaultCrypto.fromText(typedKey);
    const forged = relabel(
      await snapshot(theirCrypto, SOURCE, null, { [NOTE]: (await encryptedEntry(theirCrypto)).entry }),
      typedCrypto.keyId
    );
    const server = newServer();
    publish(server, forged);
    const { plugin } = await boot({
      settings: baseSettings({
        encryptionMode: "encrypted",
        masterKey: theirKey,
        masterKeyBackedUp: true,
        vaultSalt: SALT,
        syncSettings: false,
      }),
      state: null,
      stateServerUrl: SERVER,
    });

    plugin.requestEncryptionTarget("encrypted", typedKey, SALT);
    const backup = Modal.shown.at(-1) as unknown as { opts: { onSaved: () => Promise<void> } };
    await expect(backup.opts.onSaved()).rejects.toThrow(/does not decrypt under it/);

    expect(plugin.settings.masterKey).toBe(theirKey);
    expect((await flushToDisk(plugin)).settings.masterKey).toBe(theirKey);
  });

  it("a device with no snapshot still adopts the key its vault's head authenticates under", async () => {
    const key = generateMasterKey();
    const crypto = await VaultCrypto.fromText(key);
    const server = newServer();
    publish(server, await snapshot(crypto, SOURCE, null, { [NOTE]: (await encryptedEntry(crypto)).entry }));
    const { plugin } = await boot({
      settings: baseSettings({ encryptionMode: "plaintext", masterKey: "", syncSettings: false }),
      state: null,
      stateServerUrl: SERVER,
    });

    plugin.requestEncryptionTarget("encrypted", key, SALT);
    const backup = Modal.shown.at(-1) as unknown as { opts: { onSaved: () => Promise<void> } };
    await backup.opts.onSaved();

    expect(plugin.settings.encryptionMode).toBe("encrypted");
    expect(plugin.settings.masterKey).toBe(key);
  });
});

// --- B2/B3: shared settings document -------------------------------------------------------

async function settingsDoc(
  v: 1 | 2 | 3,
  crypto: VaultCrypto | null,
  rev: number,
  plain: Record<string, unknown>,
  vaultSalt?: string
): Promise<SettingsDoc> {
  const envelope = { updatedAt: 1000 + rev, device: "desktop", rev, ...(vaultSalt === undefined ? {} : { vaultSalt }) };
  if (v === 1) return { v: 1, ...envelope, plain };
  const keyId = crypto!.keyId;
  const aad = v === 3 ? settingsAad({ v: 3, rev, device: envelope.device, keyId, vaultSalt }) : undefined;
  return { v, ...envelope, keyId, enc: await crypto!.encryptSettingsJson(plain, aad) };
}

async function encryptedDevice(over: Partial<Persisted> = {}) {
  const key = generateMasterKey();
  const crypto = await VaultCrypto.fromText(key);
  const data: Persisted = {
    settings: baseSettings({ encryptionMode: "encrypted", masterKey: key, masterKeyBackedUp: true, vaultSalt: SALT }),
    state: null,
    stateServerUrl: SERVER,
    sharedSettings: null,
    ...over,
  };
  return { key, crypto, data };
}

const ignoredWarnings = () => Notice.shown.filter((n) => /ignored shared settings/.test(n)).length;

describe("B2: once authenticated v3 settings are absorbed, older formats never apply", () => {
  it("refuses replayed v2 and v1 documents across a reload, warning once", async () => {
    const { crypto, data } = await encryptedDevice();
    const server = newServer({ settings: await settingsDoc(2, crypto, 1, { historyLimit: 11 }) });
    const first = await boot(data, emptyVault);

    // A legacy v2 document is still accepted while nothing better has been seen.
    await first.plugin.syncNow();
    expect(first.plugin.settings.historyLimit).toBe(11);
    expect(first.plugin.settings.authenticatedSettingsEndpoint).toBe("");

    server.settings = await settingsDoc(3, crypto, 2, { historyLimit: 22 });
    await first.plugin.syncNow();
    expect(first.plugin.settings.historyLimit).toBe(22);

    // A reload from what was saved.
    const second = await boot(saves(first.plugin).at(-1)!, emptyVault);
    Notice.shown.length = 0;
    server.settings = await settingsDoc(2, crypto, 3, { historyLimit: 33 });
    await second.plugin.syncNow();
    expect(second.plugin.settings.historyLimit).toBe(22);

    server.settings = await settingsDoc(1, null, 4, { historyLimit: 44 });
    await second.plugin.syncNow();
    expect(second.plugin.settings.historyLimit).toBe(22);

    server.settings = await settingsDoc(2, crypto, 5, { historyLimit: 55 });
    await second.plugin.syncNow();
    expect(second.plugin.settings.historyLimit).toBe(22);
    expect((await flushToDisk(second.plugin)).settings.historyLimit).toBe(22);
    expect(ignoredWarnings()).toBe(1);
  });

  it("puts the latch on disk before the accepted settings take effect", async () => {
    const { crypto, data } = await encryptedDevice();
    newServer({ settings: await settingsDoc(3, crypto, 1, { historyLimit: 22 }) });
    const { plugin } = await boot(data, emptyVault);

    await plugin.syncNow();

    const written = saves(plugin);
    const latched = written.findIndex((s) => s.settings.authenticatedSettingsEndpoint === SERVER);
    const applied = written.findIndex((s) => s.settings.historyLimit === 22);
    expect(latched).toBeGreaterThanOrEqual(0);
    expect(written[latched].settings.historyLimit).toBe(DEFAULT_SETTINGS.historyLimit);
    expect(applied).toBeGreaterThan(latched);
  });

  it("does not latch on a v3 document that fails authentication or validation", async () => {
    const { crypto, data } = await encryptedDevice();
    const tampered = { ...(await settingsDoc(3, crypto, 1, { historyLimit: 11 })), rev: 7 };
    const server = newServer({ settings: tampered });
    const { plugin } = await boot(data, emptyVault);

    await plugin.syncNow();
    expect(plugin.settings.authenticatedSettingsEndpoint).toBe("");

    server.settings = await settingsDoc(3, crypto, 2, { historyLimit: "eleven" });
    await plugin.syncNow();
    expect(plugin.settings.authenticatedSettingsEndpoint).toBe("");
    expect(plugin.settings.historyLimit).toBe(DEFAULT_SETTINGS.historyLimit);

    // Not latched, so a legacy document is still honoured.
    server.settings = await settingsDoc(2, crypto, 3, { historyLimit: 13 });
    await plugin.syncNow();
    expect(plugin.settings.historyLimit).toBe(13);
    expect((await flushToDisk(plugin)).settings.authenticatedSettingsEndpoint).toBe("");
  });

  it("latches when this device publishes v3 itself, and never shares the latch", async () => {
    const { crypto, data } = await encryptedDevice();
    const server = newServer();
    const { plugin } = await boot(data, emptyVault);

    await plugin.syncNow();
    expect(server.settingsPuts).toHaveLength(1);
    const put = server.settingsPuts[0];
    expect(put.v).toBe(3);

    server.settings = await settingsDoc(2, crypto, 2, { historyLimit: 99 });
    await plugin.syncNow();
    expect(plugin.settings.historyLimit).toBe(DEFAULT_SETTINGS.historyLimit);

    expect(plugin.settings.authenticatedSettingsEndpoint).toBe(SERVER);
    if (put.v === 1) throw new Error("an encrypted device published a plaintext document");
    const shared = await crypto.decryptSettingsJson<Record<string, unknown>>(
      put.enc,
      settingsAad({ v: 3, rev: put.rev!, device: put.device, keyId: crypto.keyId, vaultSalt: put.vaultSalt })
    );
    expect(shared).not.toHaveProperty("authenticatedSettingsEndpoint");
    expect(shared).not.toHaveProperty("firstSyncNotes");
    expect(Object.keys(shared)).not.toContain("masterKey");
  });
});

describe("B3: the vault salt is adopted only from a document that opens", () => {
  it("keeps the stored salt when a v3 document's salt is swapped under fixed ciphertext", async () => {
    const { crypto, data } = await encryptedDevice();
    const published = generateVaultSalt();
    const doc = await settingsDoc(3, crypto, 1, { historyLimit: 11 }, published);
    newServer({ settings: { ...doc, vaultSalt: generateVaultSalt() } });
    const { plugin } = await boot(data, emptyVault);

    await plugin.syncNow();

    expect(plugin.settings.vaultSalt).toBe(SALT);
    const saved = await flushToDisk(plugin);
    expect(saved.settings.vaultSalt).toBe(SALT);
    expect(saved.settings.masterKey).toBe(data.settings.masterKey);
    expect(plugin.settings.historyLimit).toBe(DEFAULT_SETTINGS.historyLimit);
  });

  it("keeps the stored salt for a same-revision document whose salt was swapped", async () => {
    const { crypto, data } = await encryptedDevice({
      sharedSettings: { rev: { updatedAt: 1001, device: "desktop", rev: 1 }, fingerprint: "x" },
    });
    const doc = await settingsDoc(3, crypto, 1, { historyLimit: 11 }, generateVaultSalt());
    newServer({ settings: { ...doc, vaultSalt: generateVaultSalt() } });
    const { plugin } = await boot(data, emptyVault);

    await plugin.syncNow();

    expect((await flushToDisk(plugin)).settings.vaultSalt).toBe(SALT);
  });

  it("keeps the stored salt when a v2 document is under a different key", async () => {
    const { data } = await encryptedDevice();
    const stranger = await VaultCrypto.fromText(generateMasterKey());
    newServer({ settings: await settingsDoc(2, stranger, 1, { historyLimit: 11 }, generateVaultSalt()) });
    const { plugin } = await boot(data, emptyVault);

    await plugin.syncNow();

    expect((await flushToDisk(plugin)).settings.vaultSalt).toBe(SALT);
  });

  it("adopts the salt of an authentic document", async () => {
    const { crypto, data } = await encryptedDevice();
    const published = generateVaultSalt();
    newServer({ settings: await settingsDoc(3, crypto, 1, { historyLimit: 11 }, published) });
    const { plugin } = await boot(data, emptyVault);

    await plugin.syncNow();

    expect(plugin.settings.historyLimit).toBe(11);
    expect((await flushToDisk(plugin)).settings.vaultSalt).toBe(published);
  });
});

// --- B4: the report folder is a shared setting, checked where it becomes a path ------------

describe("B4: the report folder", () => {
  async function exportWith(folder: string) {
    const { plugin, app } = await boot(
      { settings: baseSettings({ encryptionMode: "plaintext", syncSettings: false, logNoteFolder: folder }) },
      emptyVault
    );
    const created: string[] = [];
    const folders: string[] = [];
    Object.assign(app.vault, {
      getAbstractFileByPath: (path: string) => (folders.includes(path) ? new TFolder() : null),
      createFolder: async (path: string) => {
        folders.push(path);
      },
      create: async (path: string) => {
        created.push(path);
      },
    });
    Notice.shown.length = 0;
    await plugin.exportLog();
    return { created, folders };
  }

  it.each(["../outside", "notes/../../outside", ".Obsidian/plugins", ".obsidian", "OBSIDIAN/../.obsidian/snippets"])(
    "writes no report into %s",
    async (folder) => {
      const { created, folders } = await exportWith(folder);
      expect(created).toEqual([]);
      expect(folders).toEqual([]);
      expect(Notice.shown.some((n) => /could not write the report/.test(n))).toBe(true);
    }
  );

  it("still writes the report into an ordinary folder, and at the root when empty", async () => {
    const ordinary = await exportWith("Logs/sync");
    expect(ordinary.folders).toEqual(["Logs/sync"]);
    expect(ordinary.created).toHaveLength(1);
    expect(ordinary.created[0]).toMatch(/^Logs\/sync\/r2do-sync-report-.*\.md$/);

    const root = await exportWith("");
    expect(root.created).toHaveLength(1);
    expect(root.created[0]).toMatch(/^r2do-sync-report-.*\.md$/);
  });
});

// --- B5: the first-sync consent names where the vault is going -----------------------------

describe("B5: first-sync consent after a setup link", () => {
  it("names the link's server by origin, as text, without its token or query", async () => {
    const { plugin } = await boot({
      settings: baseSettings({ encryptionMode: "plaintext", syncSettings: false }),
      state: { lastSyncedHead: "01HEAD", files: {}, keyId: null, lines: {} },
      stateServerUrl: SERVER,
    });
    requestUrlMock.impl = async () => ({ status: 200, text: '{"head":null}', json: { head: null }, headers: {} });
    Modal.shown.length = 0;

    await plugin.applySetup({
      v: 2,
      url: "https://other.example.net/<b>vault</b>?token=QUERY-SECRET#frag",
      token: "LINK-TOKEN-SECRET",
      name: "phone",
      mode: "plaintext",
    });
    await until(() => Modal.shown.length > 0, "the first-sync consent");

    const modal = Modal.shown.at(-1) as unknown as { opts: { body: readonly string[] } };
    const body = modal.opts.body.join("\n");
    expect(body).toContain("https://other.example.net");
    expect(body).not.toContain("vault.example.workers.dev");
    expect(body).not.toContain("SECRET");
    expect(body).not.toContain("<b>");
    // Rendered as the text of a paragraph, so even a hostile name could not become markup.
    const content = (Modal.shown.at(-1) as unknown as { contentEl: FakeElement }).contentEl;
    expect(content.children.some((el) => el.tag === "p" && el.text.includes("https://other.example.net"))).toBe(true);
  });
});

describe("migration obligations", () => {
  it.each([false, true])("backs up a minted key before migrating plaintext (restart: %s)", async restart => {
    const key = generateMasterKey();
    const files = { [NOTE]: { h: await sha256Hex(NOTE_BYTES), size: NOTE_BYTES.length, mtime: 1 } };
    const server = newServer({ head: SOURCE, manifests: new Map([[SOURCE, await snapshot(null, SOURCE, null, files)]]),
      blobs: new Map([[files[NOTE].h, NOTE_BYTES]]) });
    const { plugin } = await boot({
      settings: baseSettings({ encryptionMode: "plaintext", syncSettings: false }),
      state: { lastSyncedHead: SOURCE, files, keyId: null },
      pendingEncryptionTransition: restart ? { mode: "encrypted", key, backedUp: false, vaultSalt: SALT } : null,
    });
    if (!restart) plugin.requestEncryptionTarget("encrypted", key, SALT, { minted: true });
    await until(() => Modal.shown.length > 0, "backup window");
    expect(server.commits).toHaveLength(0);
    expect(plugin.settings.encryptionMode).toBe("plaintext");
    const backup = Modal.shown.at(-1) as unknown as { opts: { onSaved: () => Promise<void> } };
    await backup.opts.onSaved();
    expect(server.commits).toHaveLength(1);
    expect(plugin.settings.masterKeyBackedUp).toBe(true);
  });

  it.each(["address", "key", "token"])("drops a rewrite after a legacy setup changes the %s", async change => {
    const r = await interrupted("rekey");
    r.data.settings.syncSettings = true;
    r.server.settings = await settingsDoc(3, r.oldCrypto, 4, { historyLimit: 19 }, SALT);
    const { plugin } = await boot(r.data);
    plugin.onunload();
    const saved = saves(plugin).at(-1)!;
    const url = change === "address" ? "https://other.example.net" : SERVER;
    const masterKey = change === "key" ? generateMasterKey() : r.newKey;
    const accessToken = change === "token" ? "other-token" : saved.settings.accessToken!;
    // 1.1.8 spreads unknown settings into its save even when setup resets the vault state.
    const legacySave = {
      ...saved,
      settings: { ...saved.settings, serverUrl: url, accessToken, masterKey, firstSyncAcknowledged: false },
      stateServerUrl: url,
      state: null,
      sharedSettings: null,
    };
    const server = newServer({
      settings: await settingsDoc(3, await VaultCrypto.fromText(masterKey), 4, { historyLimit: 32 }, SALT),
    });
    const next = await boot(legacySave);
    const pass = next.plugin.syncNow();
    await until(() => Modal.shown.some(m => m.opened), "the new vault's first question");
    Modal.shown.at(-1)!.close();
    await pass;
    expect(server.requests).toEqual(["GET /api/settings"]);
    expect(next.plugin.settings.historyLimit).toBe(32);
    next.plugin.onunload();
  });

  it("rewrites the previously read policy after a crash before the deferred PUT", async () => {
    const r = await interrupted("rekey");
    r.data.settings.syncSettings = true;
    r.server.settings = await settingsDoc(3, r.oldCrypto, 4, { historyLimit: 19 }, SALT);
    const { plugin } = await boot(r.data);
    expect(plugin.settings.masterKey).toBe(r.newKey);
    expect(r.server.settingsPuts).toHaveLength(0);
    plugin.onunload();
    const next = await boot(saves(plugin).at(-1)!);
    await next.plugin.syncNow();
    expect(next.plugin.keyMismatch).toBeNull();
    expect(r.server.settingsPuts).toHaveLength(1);
    const doc = r.server.settingsPuts[0];
    expect(doc).toMatchObject({ v: 3, keyId: r.newCrypto.keyId, rev: 5 });
    if (doc.v !== 3) throw new Error("expected encrypted policy");
    const policy = await r.newCrypto.decryptSettingsJson(doc.enc, settingsAad({
      v: 3, device: doc.device, rev: 5, keyId: doc.keyId, vaultSalt: doc.vaultSalt,
    }));
    expect(policy).toMatchObject({ historyLimit: 19 });
    expect(saves(next.plugin).at(-1)?.settings.rewritePolicyRev).toBeUndefined();
  });
});

describe("conflict notices", () => {
  it("does not attribute a remote case collision to this device", async () => {
    const files: Record<string, FileEntry> = {};
    const server = newServer({ head: SOURCE });
    for (const path of ["Note.md", "note.md"]) {
      const bytes = new TextEncoder().encode(path);
      const h = await sha256Hex(bytes);
      server.blobs.set(h, bytes);
      files[path] = { h, size: bytes.length, mtime: 1 };
    }
    server.manifests.set(SOURCE, await snapshot(null, SOURCE, null, files));
    const { plugin } = await boot({ settings: baseSettings({
      encryptionMode: "plaintext", syncSettings: false, onlyPaths: "note.md", noticeLevel: "all",
    }) }, app => {
      emptyVault(app);
      Object.assign(app.vault.adapter, { writeBinary: async () => {}, mkdir: async () => {} });
    });
    await plugin.syncNow();
    expect(Notice.shown.join()).toContain("The other version is in: Snapshot history: Note.conflict-");
  });
});

describe("vault policy ownership", () => {
  const other = "https://other.example.net";

  it("publishes the legacy default shape and propagates a return to combine", async () => {
    const server = newServer();
    const device = () => boot({ settings: baseSettings({ encryptionMode: "plaintext" }) }, emptyVault);
    const { plugin: writer } = await device();
    await writer.syncNow();
    expect(server.settings).toMatchObject({ v: 1, plain: { conflictMode: "keep-both" } });
    expect(server.settings).not.toHaveProperty("plain.firstSyncNotes");

    writer.settings.firstSyncNotes = "conflict";
    await writer.saveSettings();
    await writer.syncNow();
    expect(server.settings).toMatchObject({ plain: { firstSyncNotes: "conflict" } });
    const { plugin: peer } = await device();
    await peer.syncNow();
    expect(peer.settings.firstSyncNotes).toBe("conflict");

    writer.settings.firstSyncNotes = "combine";
    await writer.saveSettings();
    await writer.syncNow();
    expect(server.settings).not.toHaveProperty("plain.firstSyncNotes");
    await peer.syncNow();
    expect(peer.settings.firstSyncNotes).toBe("combine");
    expect(server.settingsPuts).toHaveLength(3);
    peer.onunload();
    writer.onunload();
  });

  it.each(["absent", "partial", "same"])("starts a setup with the right policy: %s", async variant => {
    const server = newServer({ settings: variant === "partial" ? await settingsDoc(1, null, 3, { historyLimit: 22 }) : null });
    const { plugin } = await boot({ settings: baseSettings({
      encryptionMode: "plaintext", onlyPaths: "private/**", historyLimit: 8, lanes: 2, syncSettings: true,
    }) });
    await plugin.applySetup({ v: 2, mode: "plaintext", url: variant === "same" ? SERVER : other, token: "other", name: "phone" });
    await until(() => Modal.shown.length > 0, "first question");
    const onlyPaths = variant === "same" ? "private/**" : DEFAULT_SETTINGS.onlyPaths;
    expect(plugin.settings).toMatchObject({ onlyPaths, lanes: 2,
      historyLimit: variant === "same" ? 8 : variant === "partial" ? 22 : DEFAULT_SETTINGS.historyLimit });
    (Modal.shown[0] as unknown as { opts: { onConfirm: () => void } }).opts.onConfirm();
    await until(() => saves(plugin).some(save => (save as { log?: unknown[] }).log?.length === 1), "recorded first pass");
    expect(server.requests.filter(r => r === "GET /api/head").length).toBeGreaterThan(1);
    if (variant === "partial") expect(server.settingsPuts).toEqual([]);
    else expect(server.settingsPuts[0]).toMatchObject({ plain: { onlyPaths } });
    plugin.onunload();
  });

  it("does not publish carried values on a manually corrected address until a shared edit", async () => {
    const server = newServer();
    const { plugin } = await boot({ settings: baseSettings({
      encryptionMode: "plaintext", historyLimit: 8, syncSettings: true,
    }) });
    plugin.settings.serverUrl = other;
    plugin.settings.accessToken = "other";
    await plugin.saveSettings();
    plugin.onunload();
    const next = await boot(saves(plugin).at(-1)!);
    next.plugin.settings.lanes = 3;
    await next.plugin.saveSettings();
    const pass = next.plugin.syncNow();
    await until(() => Modal.shown.length > 0, "first question");
    (Modal.shown[0] as unknown as { opts: { onConfirm: () => void } }).opts.onConfirm();
    await pass;
    expect(next.plugin.settings.historyLimit).toBe(8);
    expect(server.settingsPuts).toEqual([]);
    next.plugin.settings.historyLimit = 11;
    await next.plugin.saveSettings();
    await next.plugin.syncNow();
    expect(server.settingsPuts).toHaveLength(1);
    expect(server.settingsPuts[0]).toMatchObject({ plain: { historyLimit: 11 } });
  });

  it("holds automatic and forced passes but retries verification on Sync now", async () => {
    const r = await interrupted("rekey");
    r.data.settings.syncOnStartup = true;
    requestUrlMock.impl = async () => { throw new Error("offline"); };
    const { plugin, app } = await boot(r.data);
    const unverified = Notice.shown.at(-1);
    expect(unverified).toContain("could not confirm");
    Notice.shown.length = 0;
    serve(r.server);
    app.workspace.fireLayoutReady();
    await flush();
    for (const action of ["forcePull", "forcePush", "rebuildHistory"] as const) {
      await plugin[action]();
      expect(Notice.shown.at(-1)).toBe('Syncing is paused until the encryption change is finished. Run "Sync now" to finish it.');
    }
    expect(Modal.shown).toEqual([]);
    expect(r.server.requests).toEqual([]);
    publish(r.server, relabel(await snapshot(r.oldCrypto, CHILD, SOURCE, r.sourceFiles), r.newCrypto.keyId));
    await plugin.syncNow();
    expect(Notice.shown.at(-1)).toBe(unverified);
    expect(r.server.requests).toEqual(["GET /api/head", `GET /api/manifests/${CHILD}`]);
    plugin.onunload();
  });

  it.each([false, true])("shares recovery and runs one manual pass (during startup: %s)", async startup => {
    const r = await interrupted("rekey");
    publish(r.server, await snapshot(r.newCrypto, CHILD, SOURCE, {
      [NOTE]: (await encryptedEntry(r.newCrypto)).entry,
    }));
    r.data.settings.syncOnStartup = startup;
    const app = new LifecycleApp();
    vaultWithNote(app);
    const plugin = new LogSyncPlugin(app as never, { id: "cloudflare-rdo-sync", name: "R2DO Sync" } as never);
    (plugin as unknown as { persisted: unknown }).persisted = r.data;
    const answer = requestUrlMock.impl!;
    let resume = () => {};
    const gate = new Promise<void>(resolve => { resume = resolve; });
    requestUrlMock.impl = async req => {
      if (!startup) throw new Error("offline");
      await gate;
      return answer(req);
    };
    const loading = plugin.onload();
    if (startup) await until(() => requestUrlMock.calls.length > 0, "startup verification");
    else await loading;
    requestUrlMock.impl = answer;
    const manual = Promise.all([plugin.syncNow(), plugin.syncNow()]);
    resume();
    await Promise.all([loading, manual]);
    app.workspace.fireLayoutReady();
    await flush();
    expect(plugin.settings.masterKey).toBe(r.newKey);
    expect(r.server.requests.filter(req => req === "GET /api/head")).toHaveLength(2);
    expect(saves(plugin).at(-1)).toMatchObject({ pendingEncryptionTransition: null, log: [{ status: "unchanged" }] });
    plugin.onunload();
  });

  it("reopens the pending backup on Sync now without starting an old-mode pass", async () => {
    const r = await interrupted("rekey");
    Object.assign(r.data.pendingEncryptionTransition!, { backedUp: false });
    const { plugin } = await boot(r.data);
    Modal.shown.at(-1)!.close();
    r.server.requests.length = 0;
    await Promise.all([plugin.syncNow(), plugin.syncNow()]);
    expect(Modal.shown).toHaveLength(2);
    expect(r.server.requests).toEqual([]);
    Modal.shown.at(-1)!.close();
    await plugin.syncNow();
    expect(Modal.shown).toHaveLength(3);
    expect(r.server.requests).toEqual([]);
    const backup = Modal.shown.at(-1) as unknown as { opts: { onSaved: () => Promise<void> } };
    await backup.opts.onSaved();
    expect(r.server.commits).toHaveLength(1);
    expect(plugin.settings.masterKey).toBe(r.newKey);
    plugin.onunload();
  });

  it.each(["rekey", "plaintext", "encrypt"] as const)("recovers a source policy that won during migration to %s", async mode => {
    const r = await interrupted(mode === "encrypt" ? "rekey" : mode);
    if (mode === "encrypt") {
      const entry = { h: await sha256Hex(NOTE_BYTES), size: NOTE_BYTES.length, mtime: 1 };
      const files = { [NOTE]: entry };
      r.server.blobs.set(entry.h, NOTE_BYTES);
      publish(r.server, await snapshot(null, SOURCE, null, files));
      r.data.state = { lastSyncedHead: SOURCE, keyId: null, files };
      Object.assign(r.data.settings, { encryptionMode: "plaintext", masterKey: "" });
    }
    const sourceDoc = (rev: number, historyLimit: number) => mode === "encrypt"
      ? settingsDoc(1, null, rev, { historyLimit }, SALT)
      : settingsDoc(3, r.oldCrypto, rev, { historyLimit }, SALT);
    r.data.settings.syncSettings = true;
    r.server.settings = await sourceDoc(4, 19);
    const winner = await sourceDoc(5, 27);
    const serveRequest = requestUrlMock.impl!;
    requestUrlMock.impl = async req => {
      if ((req as { url: string }).url.endsWith("/api/commit")) r.server.settings = winner;
      return serveRequest(req);
    };
    const { plugin } = await boot(r.data);
    expect(r.server.commits).toHaveLength(1);
    plugin.onunload();
    const next = await boot(saves(plugin).at(-1)!);
    await next.plugin.syncNow();
    expect(next.plugin.settings.historyLimit).toBe(27);
    expect(r.server.settingsPuts).toHaveLength(1);
    const doc = r.server.settingsPuts[0];
    expect(doc.rev).toBe(6);
    if (mode === "plaintext") expect(doc).toMatchObject({ v: 1, plain: { historyLimit: 27 } });
    else {
      if (doc.v !== 3) throw new Error("expected encrypted document");
      expect(doc.keyId).toBe(r.newCrypto.keyId);
      expect(await r.newCrypto.decryptSettingsJson(doc.enc, settingsAad({ ...doc, rev: 6 }))).toMatchObject({ historyLimit: 27 });
    }
    expect(JSON.stringify(saves(next.plugin).at(-1))).not.toContain(r.oldKey);
    expect(Notice.shown.join()).not.toContain(r.oldKey);
  });
});

describe("policy rewrite receipts", () => {
  it("keeps the source through a lost PUT reply and discards it on verified read-back", async () => {
    const r = await interrupted("rekey");
    r.data.settings.syncSettings = true;
    r.server.settings = await settingsDoc(3, r.oldCrypto, 4, { historyLimit: 19 }, SALT);
    const { plugin } = await boot(r.data);
    const serveRequest = requestUrlMock.impl!;
    requestUrlMock.impl = async req => {
      const response = await serveRequest(req);
      const { method, url } = req as { method: string; url: string };
      if (method === "PUT" && url.endsWith("/api/settings")) throw new Error("reply lost");
      return response;
    };
    await plugin.syncNow();
    expect(r.server.settingsPuts).toHaveLength(1);
    const disk = saves(plugin).at(-1)!;
    expect(disk.settings.rewritePolicyRev).toBe(4);
    expect(JSON.stringify(plugin.settings)).not.toContain(r.oldKey);
    plugin.onunload();
    serve(r.server);
    const next = await boot(disk);
    await next.plugin.syncNow();
    expect(r.server.settingsPuts).toHaveLength(1);
    const saved = saves(next.plugin).at(-1)!;
    expect(saved.settings.rewritePolicyRev).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain(r.oldKey);
  });
});

it("holds a retry while the encryption change is being saved", async () => {
  const r = await interrupted("plaintext");
  delete r.data.pendingEncryptionTransition;
  r.data.settings.retryAttempts = 1;
  const { plugin } = await boot(r.data);
  let release = () => {};
  const failed = new Promise<void>(resolve => { release = resolve; });
  let heads = 0;
  requestUrlMock.impl = async () => {
    heads++;
    await failed;
    return { status: 503, text: "{}", json: { error: { code: "down", message: "down" } } };
  };
  const pass = plugin.syncNow();
  await until(() => heads === 1, "the first attempt");
  // Keep the transition before stopAndWait: the old scheduler is still live.
  let pending = false;
  let resume = () => {};
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const save = plugin.saveData.bind(plugin);
  plugin.saveData = async (data: Persisted) => {
    if (data.pendingEncryptionTransition) {
      pending = true;
      await blocked;
    }
    await save(data);
  };
  plugin.requestEncryptionTarget("plaintext", "", "");
  await until(() => pending, "migration save");
  release();
  await pass;
  serve(r.server);
  resume();
  await until(() => Notice.shown.some(text => text.includes("to plaintext storage")), "migration completion");
  expect(heads).toBe(1);
  expect(Notice.shown).toContain("Syncing is paused until the encryption change is finished. Run \"Sync now\" to finish it.");
  plugin.onunload();
});

describe("setting up the same vault again", () => {
  const original = "first\nold\nlast\n";
  const theirs = "first\nnew\nlast\n";
  const mine = "first\nold\nlocal\n";

  async function pair(
    change: "key" | "on" | "off" | "same", notes: Record<string, string>,
    opts: { alias?: string; conflictMode?: Settings["conflictMode"]; firstSyncNotes?: Settings["firstSyncNotes"] } = {}
  ) {
    const api = Object.assign(new FakeServer(), newServer());
    serve(api);
    const a = new FakeVault();
    const b = new FakeVault();
    if (opts.alias) b.set(opts.alias, notes[NOTE]);
    const store = new FakeStore();
    const old = change === "on" ? "" : generateMasterKey();
    const key = change === "same" ? old : change === "off" ? "" : generateMasterKey();
    const crypto = old ? await VaultCrypto.fromText(old) : null;
    const target = key ? await VaultCrypto.fromText(key) : null;
    const peer = (cipher: VaultCrypto | null) => new SyncEngine({
      api, store, vault: a, deviceName: "A", crypto: cipher, protectPercent: 100,
    });
    for (const [path, text] of Object.entries(notes)) a.set(path, text);
    const source = peer(crypto);
    await source.sync();

    const disk = (app: LifecycleApp) => {
      app.vault.adapter = {
        list: async () => ({ files: [...b.files.keys()], folders: [] }),
        stat: async (path: string) => {
          const file = await b.stat(path);
          return file && { ...file, type: "file", ctime: 1 };
        },
        readBinary: async (path: string) => (await b.read(path)).slice().buffer,
        writeBinary: async (path: string, data: ArrayBuffer) => b.write(path, new Uint8Array(data)),
        trashSystem: async (path: string) => { await b.remove(path); return true; },
      } as never;
    };
    let { plugin } = await boot({ settings: baseSettings({
      encryptionMode: old ? "encrypted" : "plaintext", masterKey: old, masterKeyBackedUp: true,
      vaultSalt: old ? SALT : "", syncSettings: false, deviceName: "B", protectPercent: 100,
      conflictMode: opts.conflictMode ?? "keep-both",
      firstSyncNotes: opts.firstSyncNotes ?? "combine",
    }) }, disk);
    await plugin.syncNow();
    expect(plugin.hasSyncedSnapshot).toBe(true);
    for (const [path, text] of Object.entries(notes)) {
      expect(b.text(path === NOTE && opts.alias ? opts.alias : path)).toBe(text);
    }
    if (old !== key) await source.migrateEncryption(target);
    const remote = peer(target);
    const common = store.state!.files;

    async function setup(restart = false, url = SERVER) {
      Modal.shown.length = 0;
      const link = { v: 2 as const, url, token: "replacement", name: "B" };
      await plugin.applySetup(key ? { ...link, mode: "encrypted", key, vaultSalt: SALT } :
        { ...link, mode: "plaintext" });
      await until(() => Modal.shown.length > 0, "first sync after setup");
      type Question = { opts: { title: string; onConfirm: () => void; onCancel: () => void } };
      let question = Modal.shown.at(-1) as unknown as Question;
      expect(question.opts.title).toContain("first sync");
      expect(plugin.hasSyncedSnapshot).toBe(false);
      expect(plugin.settings.firstSyncAcknowledged).toBe(false);
      if (restart) {
        question.opts.onCancel();
        await flush();
        const data = saves(plugin).at(-1)!;
        plugin.onunload();
        ({ plugin } = await boot(data, disk));
        Modal.shown.length = 0;
        void plugin.syncNow();
        await until(() => Modal.shown.length > 0, "first sync after restart");
        question = Modal.shown.at(-1) as unknown as Question;
        expect(question.opts.title).toContain("first sync");
      }
      const consent = (Modal.shown.at(-1)!.contentEl as unknown as FakeElement).log.paragraphs.join(" ");
      await plugin.previewSync();
      const { preview } = Modal.shown.at(-1) as unknown as { preview: SyncPreview };
      expect(preview.continuity).toBeUndefined();
      expect(preview.guard).toBeNull();
      expect(api.commits).toHaveLength(0);
      question.opts.onConfirm();
      await until(() => saves(plugin).some(s => (s as { log?: unknown[] }).log?.length === 2), "setup pass");
      expect(plugin.hasSyncedSnapshot).toBe(true);
      expect(saves(plugin).at(-1)?.state).not.toHaveProperty("setupBase");
      return { preview, plugin, consent };
    }
    return { a, b, api, setup, remote, common };
  }

  it.each(["key", "on", "off", "same"] as const)("takes a peer edit without republishing old lines (%s)", async change => {
    const { a, b, api, remote, setup } = await pair(change, { [NOTE]: original });
    a.set(NOTE, theirs);
    await remote.sync();
    const { plugin, preview } = await setup(change !== "key");
    expect(b.text(NOTE)).toBe(theirs);
    expect(api.commits).toHaveLength(0);
    expect(preview).toMatchObject({ pull: [{ path: NOTE, action: "write" }], push: [] });
    expect((await remote.sync()).status).toBe("unchanged");
    expect(a.text(NOTE)).toBe(theirs);
    plugin.onunload();
  });

  it("publishes local edits and restores either missing side, even across a new root", async () => {
    const { a, b, remote, setup, api } = await pair("key", {
      [NOTE]: original, "a.md": "only there", "b.md": "only here", "peer.md": original,
    });
    a.delete("b.md");
    b.delete("a.md");
    b.set(NOTE, mine);
    a.set("peer.md", theirs);
    await remote.sync({ reroot: { previewedHead: api.head } });
    expect(api.manifests.get(api.head!)?.parent).toBeNull();
    const { plugin, preview } = await setup(true);
    await remote.sync();
    for (const disk of [a, b]) {
      expect(disk.text(NOTE)).toBe(mine);
      expect(disk.text("peer.md")).toBe(theirs);
      expect(disk.text("a.md")).toBe("only there");
      expect(disk.text("b.md")).toBe("only here");
    }
    expect(preview.pull).toEqual([{ path: "a.md", action: "write" }, { path: "peer.md", action: "write" }]);
    expect(preview.push).toEqual([{ path: "b.md", action: "add" }, { path: NOTE, action: "update" }]);
    b.delete("a.md");
    await plugin.syncNow();
    await remote.sync();
    expect(a.files.has("a.md")).toBe(false);
    await remote.sync({ reroot: { previewedHead: api.head } });
    await plugin.previewSync();
    const next = Modal.shown.at(-1) as unknown as { preview: SyncPreview };
    expect(next.preview.continuity?.reason).toBe("replaced");
    plugin.onunload();
  });

  it.each(["keep-both", "largest"] as const)("explains remembered edits before merging them (%s)", async conflictMode => {
    const { a, b, remote, setup } = await pair("same", { [NOTE]: original }, {
      firstSyncNotes: "conflict", conflictMode,
    });
    a.set(NOTE, "peer\nold\nlast\n");
    b.set(NOTE, mine);
    await remote.sync();
    const { plugin, consent } = await setup(true);
    expect(b.text(NOTE)).toBe("peer\nold\nlocal\n");
    expect(consent).toContain("last synced");
    expect(consent).toContain("merge independent edits");
    expect(consent).toContain(conflictMode === "keep-both" ? "both versions" : "largest");
    plugin.onunload();
  });

  it.each(["key", "same", "on", "off"] as const)("merges two edits on readable common bytes (%s)", async change => {
    const { a, b, remote, setup } = await pair(change, { [NOTE]: original });
    a.set(NOTE, "peer\nold\nlast\n");
    b.set(NOTE, mine);
    await remote.sync();
    const { plugin, preview } = await setup(true);
    expect(b.text(NOTE)).toBe("peer\nold\nlocal\n");
    expect(preview).toMatchObject({ pull: [{ path: NOTE, action: "merge" }], push: [{ path: NOTE, action: "update" }] });
    await remote.sync();
    expect(a.text(NOTE)).toBe(b.text(NOTE));
    plugin.onunload();
  });

  it("takes the peer edit at the disk spelling verified before setup", async () => {
    const { a, b, remote, setup } = await pair("key", { [NOTE]: original }, { alias: "Note.md" });
    a.set(NOTE, theirs);
    await remote.sync();
    const { plugin, preview } = await setup(true);
    expect([...b.files.keys()]).toEqual(["Note.md"]);
    expect(b.text("Note.md")).toBe(theirs);
    expect(preview).toMatchObject({ pull: [{ path: "Note.md", action: "write" }], push: [] });
    plugin.onunload();
  });

  it("finds the common bytes in a retained migration behind a collected parent", async () => {
    const { a, b, api, remote, setup } = await pair("key", { [NOTE]: original });
    const migrated = api.head!;
    a.set(NOTE, "draft");
    await remote.sync();
    const gap = api.head!;
    a.set(NOTE, "peer\nold\nlast\n");
    b.set(NOTE, mine);
    await remote.sync();
    api.serveHistoryIndex = true;
    api.manifests.delete(gap);
    api.splices.set(api.head!, { spliceParent: migrated, pruned: 1 });
    const { plugin, preview } = await setup();
    expect(b.text(NOTE)).toBe("peer\nold\nlocal\n");
    expect(preview.pull).toEqual([{ path: NOTE, action: "merge" }]);
    plugin.onunload();
  });

  it.each(["blob", "history"])("keeps both edits without the common %s", async missing => {
    // Both engines capture their clock at construction. Keep the conflict
    // name stable even if the preview and pass straddle a minute boundary.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    onTestFinished(() => { clock.mockRestore(); });
    const { a, b, remote, setup, common, api } = await pair("key", { [NOTE]: original }, { conflictMode: "keep-both" });
    a.set(NOTE, theirs);
    b.set(NOTE, mine);
    await remote.sync();
    if (missing === "blob") api.blobs.delete(common[NOTE].c!);
    else await remote.sync({ reroot: { previewedHead: api.head } });
    const { plugin, preview } = await setup(true);
    const copy = plugin.lastConflicts[0]?.copy;
    expect(copy).toMatch(/^note\.conflict-/);
    expect(preview.pull).toEqual([{ path: copy, action: "write" }]);
    expect(preview.push).toEqual([{ path: copy, action: "add" }, { path: NOTE, action: "update" }]);
    await remote.sync();
    for (const disk of [a, b]) {
      expect(disk.text(NOTE)).toBe(mine);
      expect(disk.text(copy!)).toBe(theirs);
    }
    plugin.onunload();
  });

  it("follows an overwriting conflict setting without the common version", async () => {
    const { a, b, remote, setup, common, api } = await pair("key", { [NOTE]: original }, { conflictMode: "largest" });
    const large = `${mine}${"a longer version\n".repeat(9)}`;
    a.set(NOTE, theirs);
    b.set(NOTE, large);
    await remote.sync();
    api.blobs.delete(common[NOTE].c!);
    const { plugin, preview } = await setup(true);
    expect(preview).toMatchObject({ pull: [], push: [{ path: NOTE, action: "update" }] });
    expect(plugin.lastConflicts).toMatchObject([{ path: NOTE, copy: null, kept: "ours" }]);
    await remote.sync();
    for (const disk of [a, b]) expect([...disk.files.keys()].filter(path => path.startsWith("note"))).toEqual([NOTE]);
    for (const disk of [a, b]) expect(disk.text(NOTE)).toBe(large);
    plugin.onunload();
  });

  it("does not use another address's common version", async () => {
    const { a, b, remote, setup } = await pair("same", { [NOTE]: original });
    a.set(NOTE, theirs);
    await remote.sync();
    const { plugin, preview } = await setup(true, "https://other.example.net");
    expect(preview.pull).toEqual([{ path: NOTE, action: "merge" }]);
    expect(b.text(NOTE)).toContain("old");
    expect(b.text(NOTE)).toContain("new");
    plugin.onunload();
  });
});

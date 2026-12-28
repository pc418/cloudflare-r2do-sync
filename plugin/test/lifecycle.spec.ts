import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LogSyncPlugin, {
  continuityBody,
  DEFAULT_SETTINGS,
  type Settings,
} from "../src/main";
import { SyncDiagnostics } from "../src/sync-diagnostics";
import { LEGACY_NOTICE_KEYS } from "../src/notify";
import { encodeSetupPayload } from "../src/setup-link";
import { LifecycleApp, Modal, Notice, Platform, requestUrlMock } from "./obsidian-fake";

/**
 * Drives the plugin object itself: `onload()`, the settings/persistence path, and the gates
 * around the destructive actions. Everything below `SyncEngine` already has specs; what had
 * none was the wiring — which ordering runs, what a load clears, which action asks before it
 * acts. Two review fixes landed in exactly that gap (consent reset on endpoint change, force
 * push routed through consent), so both are pinned here by tests that fail without them.
 *
 * Assertions stay on public settings, persisted data, opened modals and observable effects.
 * Private fields are deliberately never inspected: they are not the contract.
 */

// --- environment ------------------------------------------------------------------------

interface FakeTimer {
  id: number;
  fn: () => void;
  ms: number;
  kind: "interval" | "timeout";
  cleared: boolean;
}

let timers: FakeTimer[] = [];
let nextTimerId = 1;

function installGlobals(): void {
  timers = [];
  const make =
    (kind: FakeTimer["kind"]) =>
    (fn: () => void, ms: number): number => {
      const id = nextTimerId++;
      timers.push({ id, fn, ms, kind, cleared: false });
      return id;
    };
  const clear = (id: number): void => {
    const timer = timers.find((t) => t.id === id);
    if (timer !== undefined) timer.cleared = true;
  };
  const win = {
    setInterval: make("interval"),
    clearInterval: clear,
    setTimeout: make("timeout"),
    clearTimeout: clear,
  };
  Object.assign(globalThis, { window: win, document: { visibilityState: "visible" } });
}

const live = (kind: FakeTimer["kind"]) => timers.filter((t) => t.kind === kind && !t.cleared);

/** Lets fire-and-forget work (`void this.syncNow()`, staged persists) settle. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const CONFIGURED = {
  serverUrl: "https://vault.example.workers.dev",
  accessToken: "access-token",
  encryptionMode: "plaintext" as const,
};

interface PersistedData {
  settings?: Partial<Settings>;
  state?: unknown;
  stateServerUrl?: string;
  sharedSettings?: unknown;
  lastSuccessAt?: number;
}

function persisted(over: PersistedData = {}): PersistedData {
  return {
    settings: { ...CONFIGURED, firstSyncAcknowledged: true },
    state: { lastSyncedHead: "01HEAD", files: {}, keyId: null, lines: {} },
    stateServerUrl: CONFIGURED.serverUrl,
    sharedSettings: { rev: { rev: 1, updatedAt: 5, device: "other" }, fingerprint: "old" },
    ...over,
  };
}

function makePlugin(data: PersistedData | null = null): {
  plugin: LogSyncPlugin;
  app: LifecycleApp;
} {
  const app = new LifecycleApp();
  const plugin = new LogSyncPlugin(app as never, {
    id: "cloudflare-rdo-sync",
    name: "R2DO Sync",
  } as never);
  (plugin as unknown as { persisted: unknown }).persisted = data;
  return { plugin, app };
}

/** What `saveData()` last wrote, which is the only record that survives a reload. */
function lastSave(plugin: LogSyncPlugin): PersistedData {
  const saves = (plugin as unknown as { saves: PersistedData[] }).saves;
  return saves[saves.length - 1];
}

/** Outcomes of the passes that ran, oldest first, from what the device persisted. */
const outcomes = (plugin: LogSyncPlugin): string[] =>
  ((lastSave(plugin) as { log?: { status: string }[] } | undefined)?.log ?? [])
    .map((e) => e.status)
    .reverse();

/**
 * An ordinary load decides what to keep in memory and writes nothing; the next save is what
 * commits that decision. Flushing through the public method is how a test observes it
 * without reaching into private fields.
 */
async function flushToDisk(plugin: LogSyncPlugin): Promise<PersistedData> {
  await plugin.saveSettings();
  return lastSave(plugin);
}

function committedId(req: unknown): string {
  return (JSON.parse((req as { body: string }).body) as { manifest: { id: string } }).manifest.id;
}

/** Match persisted() unless the test explicitly starts with no snapshot. */
function okServer(head: string | null = "01HEAD"): void {
  requestUrlMock.impl = async (req) => {
    const { url, method } = req as { url: string; method: string };
    if (url.endsWith("/api/head")) return { status: 200, text: JSON.stringify({ head }), json: { head } };
    if (url.endsWith("/api/manifests/01HEAD")) {
      const manifest = {
        v: 1, id: "01HEAD", parent: null, device: "other", createdAt: "2026-08-20T00:00:00.000Z", files: {},
      };
      return { status: 200, text: JSON.stringify(manifest), json: manifest };
    }
    if (url.endsWith("/api/settings") && method !== "PUT") {
      return { status: 404, text: "{}", json: { error: { code: "not_found", message: "none" } } };
    }
    if (url.endsWith("/api/blobs/check")) return { status: 200, text: "{}", json: { missing: [] } };
    if (url.endsWith("/api/commit")) {
      head = committedId(req);
      return { status: 200, text: JSON.stringify({ head }), json: { head } };
    }
    return { status: 200, text: "{}", json: {} };
  };
}

function emptyVault(app: LifecycleApp): void {
  app.vault.adapter = {
    list: async () => ({ files: [], folders: [] }),
    stat: async () => null,
  } as never;
}

/**
 * A vault holding one real note. The first-sync gate now inspects the vault to decide WHICH
 * question to ask — a device with nothing of its own is offered a download rather than a
 * merge — so a test about the general gate has to have something to merge.
 */
function vaultWithANote(app: LifecycleApp): void {
  const bytes = new TextEncoder().encode("real content\n");
  const file = { path: "note.md", size: bytes.byteLength, mtime: 1 };
  app.vault.adapter = {
    list: async () => ({ files: [file.path], folders: [] }),
    stat: async () => ({ type: "file", size: file.size, mtime: file.mtime }),
    readBinary: async () => bytes.buffer,
  } as never;
}

function lastModal(): Modal & { opts?: Record<string, unknown> } {
  return Modal.shown[Modal.shown.length - 1] as Modal & { opts?: Record<string, unknown> };
}

/**
 * Waits for a confirmation window to actually open.
 *
 * A typed-phrase window sits behind a preview request, so a fixed flush count is a race: miss
 * it and the modal opens during the NEXT test, where that test's `answerConfirm` confirms the
 * wrong action. Seen doing exactly that.
 */
async function untilModal(): Promise<void> {
  for (let i = 0; i < 50 && Modal.shown.length === 0; i++) await flush();
  expect(lastModal()).toBeDefined();
}

/** Answers the confirm window the way a user would. */
function answerConfirm(accept: boolean): void {
  const modal = lastModal();
  const opts = modal.opts as
    | { onConfirm?: () => unknown; onCancel?: () => unknown }
    | undefined;
  if (accept) void opts?.onConfirm?.();
  else modal.close();
}

beforeEach(() => {
  installGlobals();
  Notice.shown.length = 0;
  Modal.shown.length = 0;
  requestUrlMock.impl = null;
  requestUrlMock.calls.length = 0;
});

afterEach(() => {
  Platform.isMobile = false;
});

// --- endpoint identity ---------------------------------------------------------------------

describe("onload() endpoint identity", () => {
  it("keeps cached state and consent when the endpoint only differs by trailing slash", async () => {
    const { plugin } = makePlugin(persisted({ stateServerUrl: `${CONFIGURED.serverUrl}/` }));
    await plugin.onload();

    expect(plugin.settings.firstSyncAcknowledged).toBe(true);
    const saved = await flushToDisk(plugin);
    expect(saved.state).not.toBeNull();
    expect(saved.sharedSettings).not.toBeNull();
  });

  it("clears state, shared settings and consent when the persisted endpoint is a different vault", async () => {
    // A hand-edited data.json can repoint a device between loads. Dropping the cached head
    // without dropping the consent would leave the flag suppressing the gate, so the first
    // pass against a stranger's files happens unwarned.
    const { plugin } = makePlugin(persisted({ stateServerUrl: "https://other.example.dev" }));
    await plugin.onload();

    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
    const saved = await flushToDisk(plugin);
    expect(saved.state).toBeNull();
    expect(saved.sharedSettings).toBeNull();
  });

  it("saveSettings() after an endpoint edit invalidates the same three things and persists it", async () => {
    const { plugin } = makePlugin(persisted());
    await plugin.onload();
    expect(plugin.settings.firstSyncAcknowledged).toBe(true);

    plugin.settings.serverUrl = "https://moved.example.workers.dev";
    await plugin.saveSettings();

    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
    const saved = lastSave(plugin);
    expect(saved.state).toBeNull();
    expect(saved.sharedSettings).toBeNull();
    expect(saved.stateServerUrl).toBe("https://moved.example.workers.dev");
    expect(saved.settings?.firstSyncAcknowledged).toBe(false);
  });

  it("saveSettings() that does not touch the endpoint keeps the cached state", async () => {
    const { plugin } = makePlugin(persisted());
    await plugin.onload();

    plugin.settings.debounceSeconds = 9;
    await plugin.saveSettings();

    expect(plugin.settings.firstSyncAcknowledged).toBe(true);
    expect(lastSave(plugin).state).not.toBeNull();
  });
});

// --- first-sync consent ----------------------------------------------------------------------

describe("first-sync consent", () => {
  // retryAttempts 0: a pass that fails must settle now rather than sleeping on the real
  // clock through the scheduler's backoff.
  const unconsented = () =>
    makePlugin(
      persisted({
        settings: { ...CONFIGURED, firstSyncAcknowledged: false, retryAttempts: 0 },
        state: null,
      })
    );

  beforeEach(() => okServer(null));

  function onlyPolicyRead(): void {
    expect(requestUrlMock.calls).toEqual([expect.objectContaining({
      method: "GET", url: `${CONFIGURED.serverUrl}/api/settings`,
    })]);
  }

  it("syncNow() reads only the shared policy before consent", async () => {
    const { plugin, app } = unconsented();
    vaultWithANote(app);
    await plugin.onload();

    const pass = plugin.syncNow();
    await flush();
    // The window is up and no files or settings have been published.
    expect(lastModal()).toBeDefined();
    onlyPolicyRead();

    answerConfirm(false);
    await pass;

    onlyPolicyRead();
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
    expect((await flushToDisk(plugin)).settings?.firstSyncAcknowledged).toBe(false);
  });

  it("dismissing the window is a refusal, not a hang", async () => {
    const { plugin, app } = unconsented();
    vaultWithANote(app);
    await plugin.onload();

    const pass = plugin.syncNow();
    await flush();
    lastModal().close(); // Obsidian runs onClose on dismissal

    await expect(pass).resolves.toBeUndefined();
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
  });

  it("accepting persists the acknowledgement and lets the pass proceed", async () => {
    const { plugin, app } = unconsented();
    await plugin.onload();
    emptyVault(app);
    okServer(null);

    const pass = plugin.syncNow();
    await flush();
    answerConfirm(true);
    await pass;

    expect(plugin.settings.firstSyncAcknowledged).toBe(true);
    expect(lastSave(plugin).settings?.firstSyncAcknowledged).toBe(true);
    expect(requestUrlMock.calls).toContainEqual(expect.objectContaining({ url: `${CONFIGURED.serverUrl}/api/head` }));
  });

  it("asks a device with nothing of its own to download rather than to merge", async () => {
    const { plugin, app } = unconsented();
    await plugin.onload();
    emptyVault(app);
    okServer(null);

    const pass = plugin.syncNow();
    await flush();

    // A different question, because the general one describes a risk this case does not carry:
    // there is nothing here to lose and nothing of its own to publish. A dialog that warns
    // about both anyway is how people learn to click through dialogs.
    const opts = lastModal().opts as { title?: string; confirmText?: string; body?: string[] };
    expect(opts.title).toMatch(/download/i);
    expect(opts.confirmText).toMatch(/download/i);
    expect(opts.body?.[0]).toMatch(/nothing on this device is published/i);

    answerConfirm(true);
    await pass;
    expect(plugin.settings.firstSyncAcknowledged).toBe(true);
  });

  it("still asks a device that has notes of its own to weigh the merge", async () => {
    const { plugin, app } = unconsented();
    vaultWithANote(app);
    await plugin.onload();
    okServer(null);

    void plugin.syncNow();
    await flush();

    const opts = lastModal().opts as { title?: string; confirmText?: string };
    expect(opts.title).toMatch(/back up/i);
    expect(opts.confirmText).toMatch(/backup/i);
    answerConfirm(false);
  });

  it("a device that already has a synced head is never asked", async () => {
    const { plugin, app } = makePlugin(
      persisted({
        settings: { ...CONFIGURED, firstSyncAcknowledged: false, retryAttempts: 0 },
      })
    );
    await plugin.onload();
    emptyVault(app);
    okServer();

    await plugin.syncNow();

    expect(Modal.shown).toHaveLength(0);
    // Recorded rather than re-asked on every pass.
    expect(plugin.settings.firstSyncAcknowledged).toBe(true);
  });

  it("forcePush() asks before previewing, and a refusal previews nothing", async () => {
    const { plugin } = unconsented();
    await plugin.onload();

    const push = plugin.forcePush();
    await flush();
    expect(lastModal()).toBeDefined();
    onlyPolicyRead();

    answerConfirm(false);
    await push;

    // No preview, no typed-phrase window, nothing published.
    expect(Modal.shown).toHaveLength(1);
    onlyPolicyRead();
  });

  it("rebuildHistory() asks too — it is the one action that deletes remote content", async () => {
    const { plugin } = unconsented();
    await plugin.onload();

    const rebuild = plugin.rebuildHistory();
    await flush();
    expect(lastModal()).toBeDefined();
    onlyPolicyRead();

    answerConfirm(false);
    await rebuild;

    expect(Modal.shown).toHaveLength(1);
    onlyPolicyRead();
  });

  it("forcePull() asks before it overwrites this device, not after", async () => {
    // The pull writes the remote over local files and only then publishes. Reaching the gate
    // through that trailing publish would accept the backup warning after the loss it warns
    // about, so this action owns the gate itself.
    const { plugin } = unconsented();
    await plugin.onload();

    const pull = plugin.forcePull();
    await flush();
    expect(lastModal()).toBeDefined();
    onlyPolicyRead();

    answerConfirm(false);
    await pull;

    expect(Modal.shown).toHaveLength(1);
    onlyPolicyRead();
  });

});

// --- setup application -----------------------------------------------------------------------

describe("applySetup()", () => {
  const payload = {
    v: 2 as const,
    url: "https://joined.example.workers.dev",
    token: "joined-token",
    name: "phone",
    mode: "encrypted" as const,
    key: "A".repeat(43) + "=",
    vaultSalt: "c2FsdHNhbHRzYWx0c2FsdA==",
  };

  it("adopts the new identity, clears the old vault's state, and gates the first pass", async () => {
    const { plugin } = makePlugin(persisted());
    await plugin.onload();
    requestUrlMock.impl = async () => ({ status: 200, text: "{}", json: { head: "01REMOTE" } });

    await plugin.applySetup(payload);
    await flush();

    expect(plugin.settings.serverUrl).toBe(payload.url);
    expect(plugin.settings.accessToken).toBe(payload.token);
    expect(plugin.settings.deviceName).toBe("phone");
    expect(plugin.settings.encryptionMode).toBe("encrypted");
    expect(plugin.settings.masterKey).toBe(payload.key);
    // Transit is not a backup, but the sending device already had one.
    expect(plugin.settings.masterKeyBackedUp).toBe(true);
    // A device pointed at a vault it has never synced owes the acknowledgement again.
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);

    const saved = lastSave(plugin);
    expect(saved.state).toBeNull();
    expect(saved.sharedSettings).toBeNull();
    // It probed the new head rather than assuming the link works.
    expect(requestUrlMock.calls.length).toBeGreaterThan(0);
  });

  it("cancels the settings push its own save scheduled, so it adopts vault policy", async () => {
    // Otherwise a just-configured device publishes its defaults over the vault's settings.
    const { plugin } = makePlugin(persisted());
    await plugin.onload();
    requestUrlMock.impl = async () => ({ status: 200, text: "{}", json: { head: null } });

    await plugin.applySetup(payload);

    expect(live("timeout")).toHaveLength(0);
  });

  it("reports a failed connection test instead of looking configured and silent", async () => {
    const { plugin } = makePlugin(persisted());
    await plugin.onload();
    requestUrlMock.impl = async () => {
      throw new Error("network down");
    };

    await plugin.applySetup(payload);
    await flush();

    expect(Notice.shown.some((n) => /connection test failed/.test(n))).toBe(true);
  });
});

// --- protocol handler -------------------------------------------------------------------------

describe("setup protocol handler", () => {
  const handler = (plugin: LogSyncPlugin) =>
    (plugin as unknown as { protocolHandlers: Map<string, (p: Record<string, string>) => unknown> })
      .protocolHandlers;

  it("registers under the setup action and routes a valid payload to the apply window", async () => {
    const { plugin } = makePlugin(persisted());
    await plugin.onload();

    const handlers = handler(plugin);
    expect([...handlers.keys()]).toEqual(["r2do-sync-setup"]);

    Modal.shown.length = 0;
    handlers.get("r2do-sync-setup")!({
      d: encodeSetupPayload({
        v: 2,
        url: "https://joined.example.workers.dev",
        token: "joined-token",
        name: "phone",
        mode: "plaintext",
      }),
    });

    // A window the user confirms — never applied straight off a URL.
    expect(Modal.shown).toHaveLength(1);
    expect(plugin.settings.serverUrl).toBe(CONFIGURED.serverUrl);
  });

  it("rejects malformed input visibly rather than silently", async () => {
    const { plugin } = makePlugin(persisted());
    await plugin.onload();

    Notice.shown.length = 0;
    Modal.shown.length = 0;
    handler(plugin).get("r2do-sync-setup")!({ d: "not-a-payload" });

    expect(Modal.shown).toHaveLength(0);
    expect(Notice.shown.some((n) => /setup link rejected/.test(n))).toBe(true);
  });
});

// --- key backup gate ---------------------------------------------------------------------------

describe("master key backup gate", () => {
  const freshEncrypted = () =>
    makePlugin({
      settings: {
        serverUrl: CONFIGURED.serverUrl,
        accessToken: CONFIGURED.accessToken,
        encryptionMode: "encrypted",
        masterKey: "",
        masterKeyBackedUp: false,
      },
    });

  it("generates and persists key material, then blocks on exactly one backup window", async () => {
    const { plugin } = freshEncrypted();
    await plugin.onload();

    expect(plugin.settings.masterKey).not.toBe("");
    expect(plugin.settings.vaultSalt).not.toBe("");
    expect(plugin.settings.masterKeyBackedUp).toBe(false);
    // Persisted before the window opens: a key shown once and never stored is a lost vault.
    expect(lastSave(plugin).settings?.masterKey).toBe(plugin.settings.masterKey);
    expect(Modal.shown).toHaveLength(1);
  });

  it("stays blocked when the window is dismissed without acknowledgement", async () => {
    const { plugin } = freshEncrypted();
    await plugin.onload();
    lastModal().close();

    expect(plugin.settings.masterKeyBackedUp).toBe(false);
    await plugin.syncNow();
    expect(Modal.shown).toHaveLength(2);
    // No engine was built, so the pass could not have talked to a server.
    expect(requestUrlMock.calls).toHaveLength(0);
  });

  it("does not re-open the window on a second rebuild", async () => {
    const { plugin } = freshEncrypted();
    await plugin.onload();
    await plugin.saveSettings();

    expect(Modal.shown).toHaveLength(1);
  });
});

// --- registration and teardown --------------------------------------------------------------------

describe("registration and teardown", () => {
  it("registers the vault listeners, commands, settings tab and status refresh", async () => {
    const { plugin, app } = makePlugin(persisted());
    await plugin.onload();

    expect(app.vault.events.map((e) => e.name).sort()).toEqual([
      "create",
      "delete",
      "modify",
      "rename",
    ]);
    const commands = (plugin as unknown as { commands: { id: string }[] }).commands;
    expect(commands.map((c) => c.id)).toContain("sync-now");
    expect(commands.map((c) => c.id)).toContain("sync-setup-qr");
    // Renaming a command id silently drops the user's hotkey, so the id is part of the contract.
    expect((plugin as unknown as { settingTabs: unknown[] }).settingTabs).toHaveLength(1);
    expect(live("interval").length).toBeGreaterThan(0);
  });

  it("defers the startup pass to layout-ready rather than running it during onload()", async () => {
    const { plugin, app } = makePlugin(
      persisted({ settings: { ...CONFIGURED, firstSyncAcknowledged: true, syncOnStartup: true } })
    );
    await plugin.onload();

    expect(app.workspace.layoutReady).toHaveLength(1);
    expect(requestUrlMock.calls).toHaveLength(0);
  });

  it("onunload() leaves no live timer behind", async () => {
    const { plugin } = makePlugin(
      persisted({ settings: { ...CONFIGURED, firstSyncAcknowledged: true, intervalMinutes: 5 } })
    );
    await plugin.onload();
    expect(live("interval").length).toBeGreaterThan(0);

    plugin.onunload();

    // Obsidian clears whatever went through `registerInterval` itself, so what has to be
    // proven here is that nothing survives that the platform is NOT holding for us.
    const registered = new Set((plugin as unknown as { intervals: number[] }).intervals);
    expect(live("interval").filter((t) => !registered.has(t.id))).toHaveLength(0);
    expect(live("timeout")).toHaveLength(0);
  });

  const resumeHandler = (plugin: LogSyncPlugin): (() => void) => {
    const domEvents = (plugin as unknown as { domEvents: { type: string; handler: () => void }[] })
      .domEvents;
    expect(domEvents.map((e) => e.type)).toEqual(["visibilitychange"]);
    return domEvents[0].handler;
  };

  const onResume = async (over: Partial<Settings>, lastPassAt: number) => {
    Platform.isMobile = true;
    const { plugin, app } = makePlugin(
      persisted({
        settings: { ...CONFIGURED, firstSyncAcknowledged: true, syncOnStartup: true, ...over },
        lastSuccessAt: lastPassAt,
      })
    );
    emptyVault(app);
    okServer();
    // Resuming is something a running app does, so layout is ready and — with startup sync on
    // — the startup pass has already run. The gap is measured from that pass, so the clock is
    // moved on by exactly the time the caller says has passed since `lastPassAt`.
    const sinceLastPass = Date.now() - lastPassAt;
    await plugin.onload();
    layoutReady(app);
    if (plugin.settings.syncOnStartup) {
      // Start the gap at a completed pass, not a request still inside the scheduler.
      await vi.waitFor(() => expect(outcomes(plugin)).toEqual(["unchanged"]));
    }
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + sinceLastPass);
    try {
      requestUrlMock.calls.length = 0;
      resumeHandler(plugin)();
      await flush();
      await flush();
      if (requestUrlMock.calls.length > 0) {
        await vi.waitFor(() => expect(outcomes(plugin)).toEqual(["unchanged", "unchanged"]));
      }
      return requestUrlMock.calls.length;
    } finally {
      clock.mockRestore();
    }
  };

  it("registers the mobile resume handler only on mobile, and it respects its own gap", async () => {
    // A resume moments after the last pass must not re-sync; the guard is time, not focus.
    expect(await onResume({ resumeSyncMinutes: 15 }, Date.now())).toBe(0);
  });

  it("syncs on resume once the gap has passed", async () => {
    expect(await onResume({ resumeSyncMinutes: 15 }, Date.now() - 20 * 60_000)).toBeGreaterThan(0);
  });

  it("never syncs on resume when the gap is zero, however long it has been", async () => {
    // 0 is the off switch, and it has to beat every other reason to sync — a device that has
    // been away for a week is exactly when a resume sync would otherwise be most certain.
    expect(await onResume({ resumeSyncMinutes: 0 }, Date.now() - 7 * 24 * 60 * 60_000)).toBe(0);
  });

  it("does not take its gap from the sync interval any more", async () => {
    // The reported complaint: a 3-minute interval used to mean every screen unlock more than
    // 3 minutes after the last pass started a sync. The two are independent now.
    const calls = await onResume(
      { intervalMinutes: 3, resumeSyncMinutes: 60 },
      Date.now() - 10 * 60_000
    );
    expect(calls).toBe(0);
  });

  it("still obeys sync on startup, because resuming IS startup on a phone", async () => {
    expect(
      await onResume({ syncOnStartup: false, resumeSyncMinutes: 1 }, Date.now() - 60 * 60_000)
    ).toBe(0);
  });

  it("registers no resume handler on desktop", async () => {
    const { plugin } = makePlugin(persisted());
    await plugin.onload();
    expect((plugin as unknown as { domEvents: unknown[] }).domEvents).toHaveLength(0);
  });

  it("an unconfigured device loads without building an engine or reaching the network", async () => {
    const { plugin } = makePlugin(null);
    await plugin.onload();

    expect(plugin.settings.serverUrl).toBe(DEFAULT_SETTINGS.serverUrl);
    expect(requestUrlMock.calls).toHaveLength(0);
    await plugin.syncNow();
    expect(Notice.shown.some((n) => /server URL and access token/.test(n))).toBe(true);
  });
});

// --- head-descent verification ----------------------------------------------------------

/**
 * A server serving a head whose history does not contain this device's own snapshot. The
 * engine's own spec covers what the walk concludes; what is wired here is who gets asked.
 */
function unrelatedHistoryServer(): void {
  requestUrlMock.impl = async (req) => {
    const { url, method } = req as { url: string; method: string };
    if (url.endsWith("/api/head")) {
      return { status: 200, text: '{"head":"01UNRELATED"}', json: { head: "01UNRELATED" } };
    }
    if (url.includes("/api/manifests/")) {
      const manifest = {
        v: 1,
        id: "01UNRELATED",
        parent: null,
        device: "somewhere-else",
        createdAt: "2026-08-13T00:00:00Z",
        files: {},
      };
      return { status: 200, text: JSON.stringify(manifest), json: manifest };
    }
    if (url.endsWith("/api/settings") && method !== "PUT") {
      return { status: 404, text: "{}", json: { error: { code: "not_found", message: "none" } } };
    }
    return { status: 200, text: "{}", json: {} };
  };
}

describe("continuity gate", () => {
  const configured = (over: Partial<Settings> = {}) =>
    makePlugin(
      persisted({
        settings: {
          ...CONFIGURED,
          firstSyncAcknowledged: true,
          retryAttempts: 0,
          intervalMinutes: 5,
          ...over,
        },
      })
    );

  it("a timer pass answers nothing, changes nothing, and says so", async () => {
    // Startup sync off, so the tick is the first pass to meet the gap: a startup pass would
    // have parked the question already, and the tick would rightly stay out of its way.
    const { plugin, app } = configured({ syncOnStartup: false });
    emptyVault(app);
    unrelatedHistoryServer();
    await plugin.onload();
    // A timer tick comes minutes into a running app, long after layout-ready.
    layoutReady(app);
    await flush();
    await flush();
    Notice.shown.length = 0;
    Modal.shown.length = 0;

    const timer = live("interval").find((t) => t.ms === 5 * 60_000);
    expect(timer).toBeDefined();
    timer!.fn();
    await flush();
    await flush();

    // Nobody is at the keyboard, so nothing may be asked and nothing may be published.
    expect(Modal.shown).toHaveLength(0);
    expect(requestUrlMock.calls.some((c) => (c as { url: string }).url.endsWith("/api/commit"))).toBe(
      false
    );
    expect(Notice.shown.some((n) => /could not trace the remote's current snapshot/.test(n))).toBe(
      true
    );
  });

  it("a sync the user started raises the window instead", async () => {
    const { plugin, app } = configured();
    emptyVault(app);
    unrelatedHistoryServer();
    await plugin.onload();
    Modal.shown.length = 0;

    const pass = plugin.syncNow();
    await flush();

    const modal = lastModal();
    expect(modal).toBeDefined();
    expect(modal.contentEl.log.headings).toContain("Cannot confirm the remote's history");
    // Dismissal is not an answer; the pass settles as "stopped" rather than hanging.
    modal.close();
    await pass;

    expect(requestUrlMock.calls.some((c) => (c as { url: string }).url.endsWith("/api/commit"))).toBe(
      false
    );
  });

  it("explains a missing head without suggesting a walk through missing history", async () => {
    const { plugin, app } = configured({ syncSettings: false });
    emptyVault(app);
    okServer(null);
    await plugin.onload();
    const pass = plugin.syncNow();
    await untilModal();
    const modal = lastModal();
    const text = modal.contentEl.log.paragraphs.join(" ");
    modal.close();
    await pass;

    expect(text).toContain("The server has no snapshot at all");
    expect(text).toContain("Remote head: (empty vault). Last synced from this device: 01head.");
    expect(text).toContain("Continuing keeps every file on this device.");
    expect(text).toContain("Stopping leaves both sides exactly as they are");
    expect(text).toContain("check the server address before continuing.");
    expect(text).not.toContain("Browse snapshot history");
    expect(text).not.toContain("away longer than the server keeps history");
    expect(lastSave(plugin).state).toMatchObject({ lastSyncedHead: "01HEAD" });
  });

  it("names the ordinary cause of each reason instead of only the alarming one", () => {
    const summary = { head: "01NEW", lastHead: "01OURS", walked: 3, alreadyApplied: 0 } as const;
    const replaced = continuityBody({ ...summary, reason: "replaced" }).join(" ");
    const truncated = continuityBody({ ...summary, reason: "truncated" }).join(" ");
    const limit = continuityBody({ ...summary, reason: "limit" }).join(" ");

    expect(replaced).toContain("Rebuild remote history");
    expect(truncated).toContain("away longer than the server keeps history");
    expect(limit).toContain("3 snapshots back");
    const unauthenticated = continuityBody({ ...summary, reason: "unauthenticated" }).join(" ");
    expect(unauthenticated).toContain("past an encryption change");
    // Every one of them names both heads and says what stopping costs, which is nothing.
    for (const text of [replaced, truncated, limit, unauthenticated]) {
      // Lower-cased, like every id on screen: `shortSnapshot` owns the rendering so no two
      // surfaces can disagree about how one looks.
      expect(text).toContain("01new");
      expect(text).toContain("01ours");
      expect(text).toContain("Stopping leaves both sides exactly as they are");
    }
  });

  it("abbreviates both heads, like every other id on screen", () => {
    // This window used to spell them in full while the notice beside it showed seven
    // characters, so the reader's first job was working out whether they were the same
    // snapshot. Realistic ULIDs here, since a short fixture id cannot show the difference.
    const head = "01K2QWERTYABCDEFGHJKMNPQRS";
    const lastHead = "01K2QWERTYABCDEFGHJZZZZZZ";
    const text = continuityBody({
      head,
      lastHead,
      reason: "replaced",
      walked: 1,
      alreadyApplied: 0,
    }).join(" ");

    expect(text).toContain("kmnpqrs");
    expect(text).toContain("zzzzzz");
    expect(text).not.toContain(head);
    expect(text).not.toContain(lastHead);
  });

  it("does not promise nothing changed when this pass already applied a verified snapshot", () => {
    // The one case where "stopping changes nothing" is a lie: an earlier turn of the same
    // pass merged a head whose ancestry it confirmed, then lost the head race.
    const text = continuityBody({
      head: "01NEW",
      lastHead: "01OURS",
      reason: "replaced",
      walked: 1,
      alreadyApplied: 2,
    }).join(" ");

    expect(text).not.toContain("Stopping leaves both sides exactly as they are");
    expect(text).toContain("Stopping publishes nothing");
    expect(text).toContain("does not undo the 2 file(s)");
  });
});

// --- notice policy, end to end -------------------------------------------------------------
//
// The unit tests in notify.spec.ts pin the decision. These pin the WIRING: every self-raised
// notice actually asks the policy, rather than most of them asking and one call site that
// nobody moved still calling `new Notice` directly. That is the failure a green unit suite
// cannot see, and it is the failure that makes "silent" a false promise.

describe("the silent level", () => {
  const withSettings = (over: Partial<Settings>) =>
    makePlugin(
      persisted({
        settings: { ...CONFIGURED, firstSyncAcknowledged: true, retryAttempts: 0, ...over },
      })
    );

  it("raises the ordinary pass notice at the default level", async () => {
    // The control: without this, a suite where nothing ever notices would pass just as well.
    const { plugin, app } = withSettings({ noticeLevel: "all" });
    emptyVault(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    expect(Notice.shown.some((n) => /R2DO Sync/.test(n))).toBe(true);
  });

  it("says nothing at all for a pass the user started, with the manual override off", async () => {
    const { plugin, app } = withSettings({
      noticeLevel: "silent",
      notifyOnStart: false,
      alwaysReportManualSync: false,
    });
    emptyVault(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    expect(Notice.shown).toEqual([]);
  });

  it("still opens with \"syncing…\" if that switch is left on, and says nothing else", async () => {
    // The deliberate seam: the opener answers a tap, which the level never governs. Pinned so
    // nobody folds it into the ladder as a tidy-up — and pinned as "only that", so folding it
    // in the other direction (leaking the summary back) fails too.
    const { plugin, app } = withSettings({
      noticeLevel: "silent",
      notifyOnStart: true,
      alwaysReportManualSync: false,
    });
    emptyVault(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    expect(Notice.shown).toEqual(["Cloudflare R2DO Sync syncing…"]);
  });

  it("says nothing when a pass fails, and still records the failure", async () => {
    // The load-bearing claim of the whole feature: silence removes the interruption, not the
    // evidence. If this ever regresses to swallowing the error too, silent mode becomes a way
    // to make a broken sync look like a working one.
    const { plugin, app } = withSettings({
      noticeLevel: "silent",
      notifyOnStart: false,
      alwaysReportManualSync: false,
    });
    emptyVault(app);
    requestUrlMock.impl = async () => {
      throw new Error("network down");
    };
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    expect(Notice.shown).toEqual([]);
    const saved = lastSave(plugin) as PersistedData & {
      log?: { status: string; detail: string }[];
      lastFailureAt?: number;
    };
    expect(saved.log?.[0]?.status).toBe("error");
    expect(saved.log?.[0]?.detail).toContain("network down");
    expect(saved.lastFailureAt).toBeGreaterThan(0);
  });

  it("still shows a failure at the problems level, where the pass summary is gone", async () => {
    // The rung's whole purpose: everything routine goes quiet, everything needing a human
    // stays loud. A level that took the failure with the chatter would be silence with extra
    // steps.
    const { plugin, app } = withSettings({ noticeLevel: "problems" });
    emptyVault(app);
    requestUrlMock.impl = async () => {
      throw new Error("network down");
    };
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    expect(Notice.shown.some((n) => /network down/.test(n))).toBe(true);
  });

  it("drops the routine summary at the problems level but keeps the pass running", async () => {
    // `syncSettings: false` because the shared-settings fetch is unmocked here and its failure
    // is itself a `problems` notice — a real one, but not the thing under test.
    const { plugin, app } = withSettings({
      noticeLevel: "problems",
      notifyOnStart: false,
      alwaysReportManualSync: false,
      syncSettings: false,
    });
    emptyVault(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    expect(Notice.shown).toEqual([]);
    const saved = lastSave(plugin) as PersistedData & { lastSuccessAt?: number };
    expect(saved.lastSuccessAt).toBeGreaterThan(0);
  });

  it("reports a pass the user started anyway, because the ladder is about the timer", async () => {
    // The default, and the whole point of the override: every rung of the ladder is reasoning
    // about sync running on its own. Someone who just tapped "Sync now" is watching the screen
    // waiting for an answer, and a control that replies with nothing reads as broken.
    const { plugin, app } = withSettings({ noticeLevel: "silent", notifyOnStart: false });
    emptyVault(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    // Both ends: the opener when the tap lands, and the summary when the work is done.
    expect(Notice.shown[0]).toBe("Cloudflare R2DO Sync syncing…");
    expect(Notice.shown.length).toBeGreaterThan(1);
  });

  it("leaves the timer silent while the override is on", async () => {
    // The seam that makes the override safe to default on. If a background pass leaked through
    // it, Silent would mean nothing at all and the ladder would be decoration.
    const { plugin, app } = withSettings({ noticeLevel: "silent", syncOnStartup: true });
    emptyVault(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;

    layoutReady(app);
    await flush();

    expect(requestUrlMock.calls.length).toBeGreaterThan(0);
    expect(Notice.shown).toEqual([]);
  });

  it("speaks when a hand-started pass fails at Silent", async () => {
    // The failure is the one thing a person who tapped sync most needs back. The stored level
    // still owns the timer's failures, which the test above pins.
    const { plugin, app } = withSettings({ noticeLevel: "silent" });
    emptyVault(app);
    requestUrlMock.impl = async () => {
      throw new Error("network down");
    };
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    expect(Notice.shown.some((n) => /network down/.test(n))).toBe(true);
  });

  it("leaves a background settings-push failure at the stored level, mid-manual-sync", async () => {
    // `#interactive` describes the MOMENT, not the notice. The shared-settings push is a
    // two-second debounce timer with no pass behind it, and it lands inside a manual sync
    // easily — change a setting, tap Sync now. Promoting it there would put an unrelated
    // failure on a silenced device's screen, which is the "sync nobody asked for" case the
    // ladder exists for. What the manual pass itself says is still promoted; the test above
    // pins that half, and this one pins that the two do not travel together.
    const { plugin, app } = makePlugin(
      persisted({
        settings: {
          ...CONFIGURED,
          firstSyncAcknowledged: true,
          retryAttempts: 0,
          noticeLevel: "silent",
          syncSettings: true,
        },
        // The device has already read revision 1, so a settings edit may publish.
      })
    );
    emptyVault(app);

    let puts = 0;
    let fireSettingsPush: (() => void) | null = null;
    requestUrlMock.impl = async (req) => {
      const { url, method } = req as { url: string; method?: string };
      if (url.endsWith("/api/settings")) {
        if (method === "PUT") {
          puts++;
          throw new Error("settings publish refused");
        }
        return { status: 404, text: "{}", json: { error: { code: "not_found", message: "none" } } };
      }
      // Mid-pass, so `#interactive` is above zero exactly as it is in a real overlap.
      if (url.endsWith("/api/head")) {
        fireSettingsPush?.();
        fireSettingsPush = null;
        return { status: 200, text: '{"head":"01HEAD"}', json: { head: "01HEAD" } };
      }
      if (url.endsWith("/api/commit")) return { status: 200, text: "{}", json: { head: committedId(req) } };
      return { status: 200, text: "{}", json: {} };
    };
    await plugin.onload();

    // Move a shared value, so the debounce is actually scheduled rather than skipped as a
    // fingerprint no-op.
    plugin.settings.protectPercent = 41;
    await plugin.saveSettings();
    const pending = live("timeout").at(-1);
    expect(pending).toBeDefined();
    fireSettingsPush = () => pending?.fn();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    // The push really was attempted and really did fail — without this the assertion below
    // would pass just as well on a test that never reached the notice at all.
    expect(puts).toBeGreaterThan(0);
    // The pass the user started still speaks. That is the override doing its job.
    expect(Notice.shown.length).toBeGreaterThan(0);
    // The unrelated background failure does not.
    expect(Notice.shown.filter((n) => /could not publish settings/.test(n))).toEqual([]);
  });

  it("puts the snapshot in the notice when the switch is on, on any pass", async () => {
    // End to end, because this is the one part of the feature a user reads directly: the id in
    // the toast has to be the id the vault is actually on, not a value from the fixture.
    const { plugin, app } = withSettings({
      noticeLevel: "all",
      showHeadInNotice: true,
      // The shared-settings document is not what this test is about, and the fixture has no
      // revision for it.
      syncSettings: false,
    });
    vaultWithANote(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    const head = (lastSave(plugin).state as { lastSyncedHead: string }).lastSyncedHead;
    expect(head).not.toBe("01HEAD");
    const label = `head at ${head.slice(-7).toLowerCase()}`;
    expect(Notice.shown.some((n) => n.includes(label))).toBe(true);

    // The second pass commits nothing, and still says which snapshot it is up to date with —
    // the case the verbose list cannot cover, since there is no new snapshot to name.
    Notice.shown.length = 0;
    await plugin.syncNow();
    await flush();
    expect(Notice.shown.some((n) => /up to date/.test(n) && n.includes(label))).toBe(true);
  });

  it("puts the snapshot on a pass that STOPPED, which is where it is asked hardest", async () => {
    // The summary never runs for a halt — "up to date" above a notice saying nothing was done
    // would be a false statement — so without this the switch quietly meant "every pass that
    // FINISHED". A halted device is exactly the one whose owner needs to know which version it
    // is sitting on.
    //
    // A real halt, not a stubbed result: the persisted state carries a snapshot taken with no
    // key, and the settings now say encrypted, which is the re-key halt in `sync.ts`.
    const { plugin, app } = makePlugin(
      persisted({
        settings: {
          ...CONFIGURED,
          firstSyncAcknowledged: true,
          retryAttempts: 0,
          noticeLevel: "all",
          showHeadInNotice: true,
          syncSettings: false,
        },
        // Taken under a key; the settings above are plaintext. That is the re-key halt in
        // `sync.ts`, and it needs no crypto to stage.
        state: { lastSyncedHead: "01HEAD", files: {}, keyId: "K1", lines: {} },
      })
    );
    emptyVault(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    const halt = Notice.shown.find((n) => /halted:/.test(n));
    expect(halt).toBeDefined();
    // The head the device is actually on, from `persisted()`'s state — abbreviated and
    // lower-cased like every other id on screen.
    expect(halt).toMatch(/head at 01head/);
    // And on exactly one notice. The same snapshot named twice in one pass reads as two.
    expect(Notice.shown.filter((n) => /head at |head: nothing committed/.test(n))).toHaveLength(1);
  });

  it("announces a force push while it runs, whatever the notice level says", async () => {
    // It is the slowest action on the page — a whole vault re-read and uploaded — and it is the
    // direct answer to a typed confirmation, which the levels never govern. A window that
    // closes onto nothing reads as an action that did not take.
    const { plugin, app } = withSettings({
      noticeLevel: "silent",
      alwaysReportManualSync: false,
      syncSettings: false,
    });
    vaultWithANote(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;

    const push = plugin.forcePush();
    // The typed-phrase window opens behind a preview request, so wait for it rather than
    // guessing at a flush count — an unanswered modal would otherwise open inside the NEXT
    // test and be answered there.
    await untilModal();
    answerConfirm(true);
    await push;
    await flush();

    expect(Notice.shown.some((n) => /publishing this device over the remote/i.test(n))).toBe(true);
  });

  it("announces a history rebuild while it runs, for the same reason", async () => {
    const { plugin, app } = withSettings({
      noticeLevel: "silent",
      alwaysReportManualSync: false,
      syncSettings: false,
    });
    vaultWithANote(app);
    // Rebuild refuses outright on a remote with no snapshot, so this one needs a head and the
    // manifest behind it before it will reach its typed-phrase window at all.
    const manifest = {
      v: 1,
      id: "01HEAD",
      parent: null,
      device: "other",
      createdAt: "2026-08-20T00:00:00.000Z",
      files: {},
    };
    requestUrlMock.impl = async (req) => {
      const { url } = req as { url: string };
      if (url.endsWith("/api/head")) return { status: 200, text: "{}", json: { head: "01HEAD" } };
      // No indexed history route, so the summary falls back to the manifest walk below —
      // which is the path an older Worker takes anyway.
      if (url.includes("/api/history")) {
        return { status: 404, text: "{}", json: { error: { code: "not_found", message: "none" } } };
      }
      if (url.includes("/api/manifests/")) {
        return { status: 200, text: "{}", json: manifest };
      }
      if (url.endsWith("/api/blobs/check")) return { status: 200, text: "{}", json: { missing: [] } };
      if (url.endsWith("/api/settings")) {
        return { status: 404, text: "{}", json: { error: { code: "not_found", message: "none" } } };
      }
      if (url.endsWith("/api/commit")) return { status: 200, text: "{}", json: { head: committedId(req) } };
      return { status: 200, text: "{}", json: {} };
    };
    await plugin.onload();
    Notice.shown.length = 0;

    const rebuild = plugin.rebuildHistory();
    await untilModal();
    answerConfirm(true);
    await rebuild;
    await flush();

    expect(Notice.shown.some((n) => /rebuilding the remote's history/i.test(n))).toBe(true);
  });

  it("still answers a click that cannot start a sync at all", async () => {
    // Not a status notice: it is the direct reply to a tap, and a control that answers nothing
    // reads as broken. Silence covers what the plugin says on its own initiative.
    const { plugin } = makePlugin(
      persisted({
        settings: { serverUrl: "", accessToken: "", noticeLevel: "silent", notifyOnStart: false },
      })
    );
    await plugin.onload();
    Notice.shown.length = 0;

    await plugin.syncNow();
    await flush();

    expect(Notice.shown.some((n) => /server URL and access token/.test(n))).toBe(true);
  });
});

// --- migrating off the five per-category booleans -------------------------------------------

describe("loading a data.json written before the notice level existed", () => {
  const loadWith = async (settings: Record<string, unknown>) => {
    const { plugin } = makePlugin(
      persisted({ settings: { ...CONFIGURED, ...settings } as Partial<Settings> })
    );
    await plugin.onload();
    return plugin;
  };

  it("carries the shipped defaults onto the loudest level", async () => {
    const plugin = await loadWith({
      notifyOnSync: true,
      notifyOnlyChanged: false,
      notifyOnChanges: true,
      notifyOnConflicts: true,
      notifyOnProblems: true,
    });
    expect(plugin.settings.noticeLevel).toBe("all");
    expect(plugin.settings.notifyOnStart).toBe(true);
  });

  it("keeps a device that had switched everything off silent, opener included", async () => {
    // The upgrade someone would notice most: they asked for quiet, and a release that handed
    // it back a "syncing…" popup would read as the setting having been ignored.
    const plugin = await loadWith({
      notifyOnSync: false,
      notifyOnChanges: false,
      notifyOnConflicts: false,
      notifyOnProblems: false,
    });
    expect(plugin.settings.noticeLevel).toBe("silent");
    expect(plugin.settings.notifyOnStart).toBe(false);
  });

  it("reads the old changes-only narrowing as the activity level", async () => {
    const plugin = await loadWith({ notifyOnSync: true, notifyOnlyChanged: true });
    expect(plugin.settings.noticeLevel).toBe("activity");
  });

  it("deletes the old keys instead of carrying them forward forever", async () => {
    const plugin = await loadWith({ notifyOnSync: false, notifyOnChanges: false });
    await plugin.saveSettings();
    const saved = lastSave(plugin) as PersistedData;
    const settings = saved.settings as unknown as Record<string, unknown>;
    for (const key of LEGACY_NOTICE_KEYS) expect(settings, key).not.toHaveProperty(key);
    expect(settings.noticeLevel).toBe("problems");
  });

  it("lets a level already chosen win over stale keys beside it", async () => {
    // A device that migrated on an earlier load can still be holding the old keys if its
    // data.json was written by an older build. Re-deriving from them every load would undo
    // the user's choice silently, once per restart.
    const plugin = await loadWith({ noticeLevel: "all", notifyOnSync: false });
    expect(plugin.settings.noticeLevel).toBe("all");
  });
});

// --- mobile status bar ----------------------------------------------------------------------

/**
 * Just enough of Obsidian's mobile DOM for `domMobileChrome` to bind to: an app container, the
 * hidden status bar, and a nav bar with a height. Built here rather than in `obsidian-fake`
 * because none of it is Obsidian's plugin API — it is the app's own layout, which is precisely
 * what makes the override worth pinning.
 */
function installMobileDom(): {
  bodyClasses: Set<string>;
  statusBarProps: Map<string, string>;
  observers: number;
  disconnects: number;
} {
  const bodyClasses = new Set<string>();
  const statusBarProps = new Map<string, string>();
  const counts = { observers: 0, disconnects: 0 };
  const statusBar = {
    style: {
      setProperty: (k: string, v: string) => statusBarProps.set(k, v),
      removeProperty: (k: string) => statusBarProps.delete(k),
    },
  };
  const navbar = { style: {} };
  const doc = {
    visibilityState: "visible",
    body: {
      classList: {
        toggle: (name: string, on: boolean) => {
          if (on) bodyClasses.add(name);
          else bodyClasses.delete(name);
        },
      },
    },
    querySelector: (selector: string) => {
      if (selector === ".app-container") return {};
      if (selector === ".app-container .status-bar") return statusBar;
      if (selector === ".mobile-navbar") return navbar;
      return null;
    },
  };
  class FakeMutationObserver {
    constructor() {
      counts.observers += 1;
    }
    observe(): void {}
    disconnect(): void {
      counts.disconnects += 1;
    }
  }
  Object.assign(globalThis, {
    document: doc,
    MutationObserver: FakeMutationObserver,
  });
  Object.assign(globalThis.window, {
    getComputedStyle: () => ({ getPropertyValue: () => "48px" }),
  });
  return {
    bodyClasses,
    statusBarProps,
    get observers() {
      return counts.observers;
    },
    get disconnects() {
      return counts.disconnects;
    },
  };
}

/** Runs the work the plugin deferred to layout-ready, as Obsidian would. */
function layoutReady(app: LifecycleApp): void {
  for (const cb of app.workspace.layoutReady) cb();
}

describe("the ribbon button pinned to the phone's bottom bar", () => {
  /** Obsidian's own behaviour: it copies the callback here and nowhere else. */
  function pinned(plugin: LogSyncPlugin, app: LifecycleApp): { tap: () => unknown } {
    const bar = { tap: (): unknown => undefined };
    (app as unknown as { mobileNavbar: unknown }).mobileNavbar = {
      updateRibbonMenuItem: () => {
        bar.tap = (plugin as unknown as { ribbonIcons: { onClick: () => unknown }[] }).ribbonIcons[0].onClick;
      },
    };
    return bar;
  }

  it("syncs with the copy of the plugin that an update has just loaded", async () => {
    Platform.isMobile = true;
    const { plugin, app } = makePlugin(persisted());
    emptyVault(app);
    okServer();
    const bar = pinned(plugin, app);
    await plugin.onload();
    layoutReady(app);
    await vi.waitFor(() => expect(outcomes(plugin)).toHaveLength(1));
    bar.tap();
    await vi.waitFor(() => expect(outcomes(plugin)).toHaveLength(2));
    expect(Notice.shown.join()).not.toContain("server URL");
  });

  it("loads where Obsidian has no such bar", async () => {
    Platform.isMobile = true;
    const { plugin, app } = makePlugin(persisted());
    emptyVault(app);
    okServer();
    await plugin.onload();
    expect(() => layoutReady(app)).not.toThrow();
    await vi.waitFor(() => expect(outcomes(plugin)).toHaveLength(1));
  });

  it("asks for an address and a token only when one is missing", async () => {
    const { plugin, app } = makePlugin(persisted());
    emptyVault(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;
    const saving = plugin.saveSettings();
    await plugin.syncNow();
    await saving;
    plugin.onunload();
    await plugin.syncNow();
    const { plugin: fresh } = makePlugin({ settings: { ...CONFIGURED, accessToken: "" } });
    await fresh.onload();
    await fresh.syncNow();
    const [applying, old, missing] = Notice.shown;
    expect(applying).toContain("still applying a change");
    expect(old).toContain("Restart Obsidian");
    expect(missing).toContain("set the server URL and access token");
  });
});

describe("mobile status bar override", () => {
  const onMobile = (over: Partial<Settings>) => {
    Platform.isMobile = true;
    return makePlugin(
      persisted({ settings: { ...CONFIGURED, firstSyncAcknowledged: true, ...over } })
    );
  };

  it("shows the bar on a mobile device that asked for it", async () => {
    const dom = installMobileDom();
    const { plugin, app } = onMobile({ mobileStatusBar: true });
    emptyVault(app);
    okServer();
    await plugin.onload();
    // The fake records layout-ready work rather than running it, which is the point: this
    // must NOT have run during `onload`, when Obsidian's chrome is not in the DOM yet.
    expect(dom.bodyClasses.size).toBe(0);
    layoutReady(app);
    await flush();

    expect(dom.bodyClasses.has("r2do-mobile-status-bar")).toBe(true);
    expect(dom.statusBarProps.get("--r2do-mobile-navbar-height")).toBe("48px");
  });

  it("leaves Obsidian's layout alone unless the setting asks", async () => {
    const dom = installMobileDom();
    const { plugin, app } = onMobile({ mobileStatusBar: false });
    emptyVault(app);
    okServer();
    await plugin.onload();
    layoutReady(app);
    await flush();

    expect(dom.bodyClasses.size).toBe(0);
    expect(dom.observers).toBe(0);
  });

  it("puts the layout back when the plugin unloads", async () => {
    // A disabled plugin that leaves the status bar forced open has not stopped working, it has
    // broken the app — and the user's only clue is a plugin they have already turned off.
    const dom = installMobileDom();
    const { plugin, app } = onMobile({ mobileStatusBar: true });
    emptyVault(app);
    okServer();
    await plugin.onload();
    layoutReady(app);
    await flush();
    expect(dom.bodyClasses.has("r2do-mobile-status-bar")).toBe(true);

    plugin.onunload();

    expect(dom.bodyClasses.has("r2do-mobile-status-bar")).toBe(false);
    expect(dom.statusBarProps.has("--r2do-mobile-navbar-height")).toBe(false);
    expect(dom.disconnects).toBe(1);
  });

  it("reports a layout it cannot find instead of failing to load", async () => {
    installMobileDom();
    // An Obsidian version that moved the status bar: the plugin must still work.
    Object.assign(globalThis, {
      document: { visibilityState: "visible", querySelector: () => null },
    });
    // At the silent level, which is the state that makes this message load-bearing: the whole
    // reason silencing notices is offered is that the status bar carries the state instead.
    // The opener is off too, so a leak through the policy cannot hide behind it.
    const { plugin, app } = onMobile({
      mobileStatusBar: true,
      noticeLevel: "silent",
      notifyOnStart: false,
    });
    emptyVault(app);
    okServer();
    Notice.shown.length = 0;
    await plugin.onload();
    layoutReady(app);
    await flush();

    expect(plugin.applyMobileStatusBar()).toMatch(/app container was not found/);
    // Said on screen at startup, not only into the console — and deliberately NOT routed
    // through the notice policy. Someone who silenced notices did it because the status bar
    // was carrying the state; if the bar could not be shown, that trade has stopped holding
    // and a console line nobody opens is how a device ends up with neither.
    expect(Notice.shown.some((n) => /app container was not found/.test(n))).toBe(true);
  });

  it("does nothing on desktop, where the bar is already visible", async () => {
    const dom = installMobileDom();
    Platform.isMobile = false;
    const { plugin, app } = makePlugin(
      persisted({ settings: { ...CONFIGURED, firstSyncAcknowledged: true, mobileStatusBar: true } })
    );
    emptyVault(app);
    okServer();
    await plugin.onload();
    layoutReady(app);
    await flush();
    expect(dom.bodyClasses.size).toBe(0);

    // Called directly, because `onload` never reaches it on desktop — this pins the guard
    // inside the method rather than only the one at the call site. The settings row is mobile
    // only, but a stale `mobileStatusBar: true` carried over from a phone by shared settings
    // or a copied `data.json` would otherwise override the desktop layout for no reason.
    expect(plugin.applyMobileStatusBar()).toBeNull();
    expect(dom.bodyClasses.size).toBe(0);
  });
});

// --- the notice name ------------------------------------------------------------------------

describe("notice name", () => {
  const failingServer = (): void => {
    requestUrlMock.impl = async () => {
      throw new Error("network down");
    };
  };

  const noticeAfterFailedSync = async (over: Partial<Settings>): Promise<string> => {
    const { plugin, app } = makePlugin(
      persisted({
        settings: {
          ...CONFIGURED,
          firstSyncAcknowledged: true,
          retryAttempts: 0,
          // Off, or the shared-settings check fails first with the same message and this
          // asserts against the wrong notice.
          syncSettings: false,
          ...over,
        },
      })
    );
    emptyVault(app);
    failingServer();
    await plugin.onload();
    Notice.shown.length = 0;
    await plugin.syncNow();
    await flush();
    const shown = Notice.shown.find((n) => /network down/.test(n));
    expect(shown, "no failure notice was raised at all").toBeDefined();
    return shown!;
  };

  it("labels notices with the configured name", async () => {
    expect(await noticeAfterFailedSync({})).toBe("Cloudflare R2DO Sync error: network down");
  });

  it("uses a name the user typed", async () => {
    expect(await noticeAfterFailedSync({ noticePrefix: "Vault" })).toBe(
      "Vault error: network down"
    );
  });

  it("drops the label when the toggle is off, leaving a sentence rather than a hole", async () => {
    // Every message is written to read correctly with and without the label in front of it.
    // A message that only parsed with the prefix attached would read as truncated here.
    expect(await noticeAfterFailedSync({ showNoticePrefix: false })).toBe("error: network down");
  });

  it("keeps the typed name while the label is switched off", async () => {
    // The two are separate settings precisely so this round-trips.
    expect(
      await noticeAfterFailedSync({ noticePrefix: "Vault", showNoticePrefix: false })
    ).toBe("error: network down");
  });

  it("treats a blank name as no name, without a leading space", async () => {
    expect(await noticeAfterFailedSync({ noticePrefix: "   " })).toBe("error: network down");
  });

  // The pass summary is the one message built with a leading newline, so that the detail sits
  // on its own line BELOW the name. Every test above asserts a single-line message, which is
  // exactly why this shape got its own bug: with the label off the newline had nothing left to
  // sit below and rendered as a blank first line.
  const summaryAfterOkSync = async (over: Partial<Settings>): Promise<string> => {
    const { plugin, app } = makePlugin(
      persisted({
        settings: {
          ...CONFIGURED,
          firstSyncAcknowledged: true,
          retryAttempts: 0,
          syncSettings: false,
          // `all`, not the shipped `activity`: what is under test is the label's shape on a
          // summary, and "up to date" is the shortest summary that exercises the leading
          // newline. At `activity` an idle pass correctly says nothing and there is no shape
          // left to assert on.
          noticeLevel: "all",
          notifyOnStart: false,
          ...over,
        },
      })
    );
    emptyVault(app);
    okServer();
    await plugin.onload();
    Notice.shown.length = 0;
    await plugin.syncNow();
    await flush();
    const shown = Notice.shown.find((n) => /up to date/.test(n));
    expect(shown, "no pass summary was raised at all").toBeDefined();
    return shown!;
  };

  it("puts the summary on its own line under the name", async () => {
    expect(await summaryAfterOkSync({})).toBe("Cloudflare R2DO Sync\nup to date");
  });

  it("starts the summary with the text, not a blank line, when the label is off", async () => {
    // The newline exists only to get below the name. Without a name it is a hole where the
    // label used to be — turning the label off should give back the row it occupied.
    const summary = await summaryAfterOkSync({ showNoticePrefix: false });
    expect(summary).toBe("up to date");
    expect(summary.startsWith("\n")).toBe(false);
  });

  it("does the same for a blank name", async () => {
    expect(await summaryAfterOkSync({ noticePrefix: "" })).toBe("up to date");
  });
});

/**
 * A vault whose folder tree the test controls, including folders holding no file anywhere
 * beneath them. That state is invisible to `list()` — a folder exists only as the parent of a
 * file it holds — which is the whole reason the cleanup command has to walk directories.
 */
function vaultTree(
  app: LifecycleApp,
  tree: { files?: string[]; folders?: string[]; recursiveOnly?: boolean }
): { files: Set<string>; removed: string[]; beforeRmdir: null | ((path: string) => Promise<void>) } {
  const files = new Set(tree.files ?? []);
  const folders = new Set(tree.folders ?? []);
  for (const path of [...files, ...folders]) {
    const segments = path.split("/");
    const last = folders.has(path) ? segments.length : segments.length - 1;
    for (let i = 1; i <= last; i++) folders.add(segments.slice(0, i).join("/"));
  }
  const removed: string[] = [];
  /** Lets a test hold one removal open, so another operation genuinely queues behind it. */
  const handle: { files: Set<string>; removed: string[]; beforeRmdir: null | ((path: string) => Promise<void>) } =
    { files, removed, beforeRmdir: null };
  const childrenOf = (path: string, of: Set<string>): string[] => {
    const prefix = path === "" ? "" : `${path}/`;
    return [...of].filter(
      (p) => p !== path && p.startsWith(prefix) && !p.slice(prefix.length).includes("/")
    );
  };
  app.vault.adapter = {
    list: async (path: string) => ({
      files: childrenOf(path, files).sort(),
      folders: childrenOf(path, folders).sort(),
    }),
    stat: async (path: string) =>
      files.has(path)
        ? { type: "file", size: 1, mtime: 1 }
        : folders.has(path)
          ? { type: "folder", size: 0, mtime: 1 }
          : null,
    rmdir: async (path: string, recursive: boolean) => {
      if (handle.beforeRmdir !== null) await handle.beforeRmdir(path);
      if (!recursive && tree.recursiveOnly) throw new Error(`rm returned EISDIR: ${path}`);
      if (recursive && !tree.recursiveOnly) throw new Error("unexpected recursive removal");
      if (childrenOf(path, files).length || childrenOf(path, folders).length) {
        throw new Error(`ENOTEMPTY: ${path}`);
      }
      folders.delete(path);
      removed.push(path);
    },
  } as never;
  return handle;
}

describe("removing empty folders", () => {
  const idle = (over: Partial<Settings> = {}) =>
    makePlugin(
      persisted({
        settings: { ...CONFIGURED, firstSyncAcknowledged: true, syncOnStartup: false, ...over },
      })
    );

  /** Answers the window and waits for the removal it starts, rather than for a flush count. */
  async function confirmAndWait(): Promise<void> {
    const opts = lastModal().opts as { onConfirm?: () => unknown } | undefined;
    await opts?.onConfirm?.();
  }

  function offered(): unknown {
    return (lastModal().opts as { list?: readonly string[] } | undefined)?.list;
  }

  it.each(["forcePull", "forcePush", "rebuildHistory", "removeEmptyFolders"] as const)(
    "explains a connection change after the preview of %s", async action => {
      const { plugin, app } = idle({ syncSettings: false });
      vaultTree(app, { folders: ["empty"], files: [] });
      requestUrlMock.impl = async req => {
        const { url } = req as { url: string };
        if (url.includes("/api/history")) return { status: 404, text: "{}", json: { error: { code: "not_found", message: "none" } } };
        const json = url.endsWith("/api/head") ? { head: "01HEAD" } :
          { v: 1, id: "01HEAD", parent: null, device: "other", createdAt: "2026-08-20T00:00:00Z", files: {} };
        return { status: 200, text: JSON.stringify(json), json };
      };
      await plugin.onload();
      await plugin[action]();
      expect(lastModal()?.opts?.onConfirm).toBeDefined();
      plugin.settings.accessToken = "replacement";
      await plugin.saveSettings();
      const calls = requestUrlMock.calls.length;
      await confirmAndWait();
      expect(requestUrlMock.calls).toHaveLength(calls);
      expect(Notice.shown.at(-1)).toBe("R2DO Sync: the connection changed while this was running, so it stopped. Some files may already have changed.");
    }
  );

  it("says so, and opens no window, when there is nothing to remove", async () => {
    const { plugin, app } = idle();
    const tree = vaultTree(app, { files: ["note.md", "a/b/deep.md"] });
    await plugin.onload();
    Modal.shown.length = 0;
    Notice.shown.length = 0;

    await plugin.removeEmptyFolders();

    expect(Modal.shown).toHaveLength(0);
    expect(Notice.shown.join(" ")).toContain("no empty folders");
    expect(tree.removed).toEqual([]);
  });

  it("names the whole skeleton and removes it deepest-first once confirmed", async () => {
    // `removeFolderIfEmpty` is leaf-only, so offering just `a` would remove nothing at all.
    const { plugin, app } = idle();
    const tree = vaultTree(app, { files: ["note.md"], folders: ["a/b/c"] });
    await plugin.onload();
    Modal.shown.length = 0;
    Notice.shown.length = 0;

    await plugin.removeEmptyFolders();
    await untilModal();

    expect(offered()).toEqual(["a/b/c", "a/b", "a"]);
    // The list is rendered, not just carried: a count alone is not something anyone can check.
    const body = (lastModal().contentEl as unknown as { texts(): string[] }).texts().join(" ");
    expect(body).toContain("a/b/c");

    await confirmAndWait();

    expect(tree.removed).toEqual(["a/b/c", "a/b", "a"]);
    expect(Notice.shown.join(" ")).toContain("removed 3 empty folders");
  });

  it("leaves an empty folder in place when the adapter offers only recursive removal", async () => {
    const { plugin, app } = idle();
    const tree = vaultTree(app, { folders: ["ghost"], recursiveOnly: true });
    await plugin.onload();
    Notice.shown.length = 0;
    await plugin.removeEmptyFolders();
    await untilModal();
    expect(offered()).toEqual(["ghost"]);
    await confirmAndWait();

    expect(tree.removed).toEqual([]);
    expect(Notice.shown.join(" ")).toContain(
      "removed 0 empty folders; left 1 in place (no longer empty, or Obsidian cannot remove them safely)"
    );
  });

  it("removes nothing when the window is dismissed", async () => {
    const { plugin, app } = idle();
    const tree = vaultTree(app, { files: ["note.md"], folders: ["ghost"] });
    await plugin.onload();
    Modal.shown.length = 0;

    await plugin.removeEmptyFolders();
    await untilModal();
    answerConfirm(false);
    await flush();

    expect(tree.removed).toEqual([]);
  });

  it("re-checks each folder, so one that filled while the window was open is kept", async () => {
    // The confirmed list is a snapshot of a moving filesystem. Being allowed to go stale is
    // the point: the fresh listing inside removeFolderIfEmpty is what decides, every time.
    const { plugin, app } = idle();
    const tree = vaultTree(app, { files: ["note.md"], folders: ["ghost", "refilled"] });
    await plugin.onload();
    Modal.shown.length = 0;
    Notice.shown.length = 0;

    await plugin.removeEmptyFolders();
    await untilModal();
    expect(offered()).toEqual(["ghost", "refilled"]);

    tree.files.add("refilled/new.md");
    await confirmAndWait();

    expect(tree.removed).toEqual(["ghost"]);
    expect(tree.files.has("refilled/new.md")).toBe(true);
    expect(Notice.shown.join(" ")).toContain(
      "left 1 in place (no longer empty, or Obsidian cannot remove them safely)"
    );
  });

  it("offers only folders this device syncs, and never a parent of one it skipped", async () => {
    const { plugin, app } = idle({ excludes: "Archive/**" });
    vaultTree(app, {
      files: ["note.md"],
      // `.git` is junk this plugin never scans; `Archive/Old` is excluded by the glob. Both
      // were made by someone else and are not this button's to tidy. `Archive` itself is in
      // scope but cannot go while `Archive/Old` stands, so offering it would be a promise
      // that has to break.
      folders: ["Notes/Gone", "Archive/Old", ".git/refs/tags"],
    });
    await plugin.onload();
    Modal.shown.length = 0;

    await plugin.removeEmptyFolders();
    await untilModal();

    expect(offered()).toEqual(["Notes/Gone", "Notes"]);
  });

  it("does not offer the very folder an exclude glob was written for", async () => {
    // `.trash/**` is the DEFAULT exclude and never matches `.trash` itself, so reading the
    // folder with the file predicate offered to remove the folder the user had excluded.
    const { plugin, app } = idle({ excludes: ".trash/**" });
    vaultTree(app, { files: ["note.md"], folders: [".trash", "ghost"] });
    await plugin.onload();
    Modal.shown.length = 0;

    await plugin.removeEmptyFolders();
    await untilModal();

    expect(offered()).toEqual(["ghost"]);
  });

  it("never offers this plugin's own folder, which holds the key", async () => {
    const { plugin, app } = idle({ syncConfigDir: true });
    vaultTree(app, {
      files: ["note.md"],
      folders: [".obsidian/plugins/cloudflare-rdo-sync/cache"],
    });
    await plugin.onload();
    Modal.shown.length = 0;
    Notice.shown.length = 0;

    await plugin.removeEmptyFolders();

    expect(Modal.shown).toHaveLength(0);
    expect(Notice.shown.join(" ")).toContain("no empty folders");
  });

  it("blocks a replacement scheduler behind cleanup started during a rebuild", async () => {
    const { plugin, app } = idle({ syncSettings: false });
    const tree = vaultTree(app, { folders: ["ghost"] });
    okServer();
    await plugin.onload();
    await plugin.removeEmptyFolders();
    let releaseSave = () => {};
    vi.spyOn(plugin, "saveData").mockImplementationOnce(() => new Promise<void>(r => (releaseSave = r)));
    const save = plugin.saveSettings();
    let releaseRemoval = () => {};
    let started = false;
    tree.beforeRmdir = () => new Promise<void>(r => { started = true; releaseRemoval = r; });
    const cleanup = confirmAndWait();
    await vi.waitFor(() => expect(started).toBe(true));
    releaseSave();
    await save;
    const pass = plugin.syncNow();
    await flush();
    expect(requestUrlMock.calls).toEqual([]);
    releaseRemoval();
    await Promise.all([cleanup, pass]);
    expect(tree.removed).toEqual(["ghost"]);
    expect(requestUrlMock.calls.length).toBeGreaterThan(0);
  });

  it("says it is waiting, not removing, while something else holds the lane", async () => {
    // The wait can be a whole sync pass plus its retry backoff. Two cleanups are the cheapest
    // way to occupy the lane deterministically; what is being pinned is the wording, which
    // must follow what is actually happening rather than what the notice started as.
    const { plugin, app } = idle();
    const tree = vaultTree(app, { files: ["note.md"], folders: ["ghost", "other"] });
    await plugin.onload();

    await plugin.removeEmptyFolders();
    await untilModal();
    const firstWindow = lastModal();
    await plugin.removeEmptyFolders();
    await untilModal();
    const secondWindow = lastModal();
    expect(secondWindow).not.toBe(firstWindow);
    Notice.shown.length = 0;

    const confirmOf = (m: Modal): (() => unknown) =>
      (m as unknown as { opts: { onConfirm: () => unknown } }).opts.onConfirm;
    // Both in the same tick, so the second genuinely queues behind the first.
    const first = confirmOf(firstWindow)() as Promise<void>;
    const second = confirmOf(secondWindow)() as Promise<void>;

    expect(Notice.shown.join(" ")).toContain("waiting for the current sync to finish");

    await first;
    await second;
    expect(tree.removed).toEqual(["ghost", "other"]);
  });

  /**
   * Holds `#vaultRewrite` open by starting a restore-all whose first request never answers.
   * Whole-vault rewrites set that flag but run outside the scheduler lane, so it is the only
   * thing a cleanup can see them through.
   */
  async function startHangingRewrite(plugin: LogSyncPlugin): Promise<void> {
    requestUrlMock.impl = async () => await new Promise(() => {});
    await plugin.openHistory();
    const history = lastModal() as unknown as {
      deps: { restoreAll: (id: string) => Promise<unknown> };
    };
    void history.deps.restoreAll("01J000000000000000000000").catch(() => {});
    await flush();
  }

  it("refuses to even look while a whole-vault rewrite is running", async () => {
    const { plugin, app } = idle();
    const tree = vaultTree(app, { files: ["note.md"], folders: ["ghost"] });
    await plugin.onload();
    await startHangingRewrite(plugin);
    Modal.shown.length = 0;
    Notice.shown.length = 0;

    await plugin.removeEmptyFolders();

    // Not "no empty folders": that answer would be about a vault already being rewritten.
    expect(Modal.shown).toHaveLength(0);
    expect(Notice.shown.join(" ")).toContain("being rewritten");
    expect(tree.removed).toEqual([]);
  });

  it("stops rather than removing when a rewrite starts while it waits for the lane", async () => {
    // The long window, and the one an entry check cannot cover: the removal can sit in the
    // lane behind a whole sync pass plus its retry backoff, and a rewrite that begins during
    // that wait runs outside the lane entirely.
    const { plugin, app } = idle();
    const tree = vaultTree(app, { files: ["note.md"], folders: ["first", "second"] });
    await plugin.onload();

    // Two cleanups, so the second is genuinely queued rather than granted straight away.
    await plugin.removeEmptyFolders();
    await untilModal();
    const confirmFirst = (lastModal() as unknown as { opts: { onConfirm: () => Promise<void> } })
      .opts.onConfirm;
    await plugin.removeEmptyFolders();
    await untilModal();
    const confirmSecond = (lastModal() as unknown as { opts: { onConfirm: () => Promise<void> } })
      .opts.onConfirm;

    let release = (): void => {};
    tree.beforeRmdir = () => new Promise<void>((resolve) => (release = resolve));

    const first = confirmFirst();
    const second = confirmSecond();
    await flush();
    Notice.shown.length = 0;

    // Starts after both entry checks have already passed, while the second still waits.
    await startHangingRewrite(plugin);
    tree.beforeRmdir = null;
    release();
    await first;
    await second;

    // The first was already under way and finishes; the second never touches the disk.
    expect(tree.removed).toEqual(["first", "second"]);
    expect(Notice.shown.join(" ")).toContain("being rewritten, so nothing was removed");
  });

  it("reports a folder it could not remove instead of counting it as done", async () => {
    const { plugin, app } = idle();
    const tree = vaultTree(app, { files: ["note.md"], folders: ["ghost"] });
    await plugin.onload();
    const adapter = app.vault.adapter as unknown as { rmdir: unknown };
    adapter.rmdir = async () => {
      throw new Error("EPERM");
    };
    Modal.shown.length = 0;
    Notice.shown.length = 0;

    await plugin.removeEmptyFolders();
    await untilModal();
    await confirmAndWait();

    expect(tree.removed).toEqual([]);
    const said = Notice.shown.join(" ");
    expect(said).toContain("removed 0 empty folders");
    expect(said).toContain("ghost");
    expect(said).toContain("EPERM");
  });
});

// --- applySetup as a programmatic caller -------------------------------------------------
//
// A human clicking serialises these; the onboarding form does not. `applySetup` is now called
// from code, which is the caller class that can re-enter sync before the join has settled.

describe("applySetup called programmatically", () => {
  // Deliberately a DIFFERENT vault from CONFIGURED: with the same URL and token the
  // assertions below would hold no matter what the join did.
  const PAYLOAD = {
    v: 2 as const,
    url: "https://joined.example.workers.dev",
    name: "joined-device",
    token: "joined-token",
    mode: "plaintext" as const,
  };

  it("settles its own flags before anything it starts can read them", async () => {
    const { plugin } = makePlugin(
      persisted({ settings: { ...CONFIGURED, retryAttempts: 0 }, state: null })
    );
    await plugin.onload();
    requestUrlMock.calls.length = 0;

    // Genuinely concurrent, which the first version of this test was not: awaiting the join
    // before syncing serialises the two and would pass even if the flags were only settled at
    // the very end of `applySetup`. Here the sync is started while the join is still in
    // flight, which is the shape a programmatic caller can actually produce.
    const join = plugin.applySetup(PAYLOAD);
    const sync = plugin.syncNow();
    await Promise.all([join, sync]);
    await flush();

    // Whatever ran, it ran against the joined vault — never the previous credentials.
    expect(plugin.settings.serverUrl).toBe(PAYLOAD.url);
    expect(plugin.settings.accessToken).toBe(PAYLOAD.token);
    expect(plugin.settings.deviceName).toBe(PAYLOAD.name);
    expect(plugin.settings.encryptionMode).toBe("plaintext");
    expect(plugin.settings.masterKey).toBe("");
    for (const call of requestUrlMock.calls as { url: string }[]) {
      expect(String(call.url)).toContain("joined.example.workers.dev");
    }
    // And the joined state is what reached disk, not a half-applied mixture.
    const saved = await flushToDisk(plugin);
    expect(saved.settings?.serverUrl).toBe(PAYLOAD.url);
    expect(saved.settings?.accessToken).toBe(PAYLOAD.token);
  });

  it("does not leave the first-sync gate acknowledged from the previous vault", async () => {
    // The reconciliation ahead is with a different set of remote files, so the acknowledgement
    // is owed again — and a programmatic caller must not be able to skip past that.
    const { plugin } = makePlugin(
      persisted({
        settings: { ...CONFIGURED, firstSyncAcknowledged: true, retryAttempts: 0 },
        state: null,
      })
    );
    await plugin.onload();

    await plugin.applySetup(PAYLOAD);
    await flush();

    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
  });

  it("puts the whole device back when the join cannot be saved", async () => {
    // Settings alone are not the device: applySetup also clears the synced state, the shared
    // settings and the key-mismatch flag. A rollback that restored only the fields would leave
    // a device that had forgotten its merge base while reporting it was untouched.
    //
    // The device starts with a synced head and an acknowledgement, because the join clears
    // both: starting from none, a rollback that put nothing back would look the same.
    const { plugin } = makePlugin(
      persisted({ settings: { ...CONFIGURED, firstSyncAcknowledged: true, retryAttempts: 0 } })
    );
    await plugin.onload();
    const before = structuredClone(await flushToDisk(plugin));
    expect(before.state).toMatchObject({ lastSyncedHead: "01HEAD" });
    expect(before.sharedSettings).toMatchObject({ rev: { rev: 1, updatedAt: 5, device: "other" } });

    // The save is what fails — the shape the review named, where the write can reject after
    // every field has already been assigned.
    const original = plugin.saveSettings.bind(plugin);
    let failed = false;
    plugin.saveSettings = () => {
      failed = true;
      plugin.saveSettings = original;
      return Promise.reject(new Error("disk full"));
    };

    await expect(plugin.applySetup(PAYLOAD)).rejects.toThrow(/disk full/);
    expect(failed).toBe(true);

    expect(plugin.settings.serverUrl).toBe(CONFIGURED.serverUrl);
    expect(plugin.settings.accessToken).toBe(CONFIGURED.accessToken);
    expect(plugin.settings.firstSyncAcknowledged).toBe(true);
    const after = await flushToDisk(plugin);
    expect(after.state).toEqual(before.state);
    expect(after.sharedSettings).toEqual(before.sharedSettings);
    expect(after.stateServerUrl).toBe(before.stateServerUrl);
  });
});

// --- startup readiness gate ---------------------------------------------------------------
//
// Obsidian fires `create` once for EVERY existing file while the vault loads, and it does so
// after `onload()` has registered its listeners but before layout-ready (see the `Vault.on`
// docs in obsidian.d.ts). Those are not edits. Before this gate they scheduled an ordinary
// debounced pass, which ran whenever layout-ready came later than the debounce window — on a
// phone, in the middle of Obsidian's own startup — and ran even with "Sync on startup" off.
// PIN (lead assignment 2026-09-25, iPhone startup memory): automatic passes wait for
// layout-ready; pre-ready vault events leave a full audit owed rather than scheduling one;
// manual actions are not gated.

describe("startup readiness gate", () => {
  const PATHS = ["n0.md", "n1.md", "n2.md", "n3.md"];
  const text = (path: string, version = 1) => new TextEncoder().encode(`${path} v${version}\n`);

  interface CountingVault {
    lists: number;
    reads: string[];
    content: Map<string, Uint8Array>;
  }

  /** A synthetic vault that records every listing and read a pass makes. */
  function countingVault(app: LifecycleApp): CountingVault {
    const vault: CountingVault = {
      lists: 0,
      reads: [],
      content: new Map(PATHS.map((p) => [p, text(p)])),
    };
    app.vault.adapter = {
      list: async () => {
        vault.lists++;
        return { files: [...vault.content.keys()], folders: [] };
      },
      stat: async (path: string) => {
        const bytes = vault.content.get(path);
        return bytes === undefined ? null : { type: "file", size: bytes.byteLength, mtime: 1 };
      },
      readBinary: async (path: string) => {
        vault.reads.push(path);
        return vault.content.get(path)!.slice().buffer;
      },
    } as never;
    return vault;
  }

  /**
   * Serves only this device's own commits, so a pass never has anything to pull: the head is
   * the one this device last absorbed, and each commit moves it.
   */
  function steadyServer(): void {
    let head = "01HEAD";
    requestUrlMock.impl = async (req) => {
      const url = (req as { url: string }).url;
      if (url.endsWith("/api/head")) return { status: 200, text: "", json: { head } };
      if (url.endsWith("/api/settings")) {
        return { status: 404, text: "{}", json: { error: { code: "not_found", message: "none" } } };
      }
      if (url.endsWith("/api/blobs/check")) return { status: 200, text: "", json: { missing: [] } };
      if (url.endsWith("/api/commit")) {
        head = committedId(req);
        return { status: 200, text: "", json: { head } };
      }
      throw new Error(`unexpected request in a steady-state test: ${url}`);
    };
  }

  const headCalls = () =>
    requestUrlMock.calls.filter((c) => (c as { url: string }).url.endsWith("/api/head")).length;

  /** Every event the vault fires for its existing files while it loads. */
  function vaultLoadBurst(app: LifecycleApp): void {
    for (const path of PATHS) app.vault.fire("create", { path });
  }

  /** Runs the scheduler's debounce and whatever pass it starts to completion. */
  async function elapse(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1);
  }

  /** A request can finish before the scheduler's asynchronous result is persisted. */
  // A pass awaits real macrotasks (WebCrypto, the recovery marker's writes), so fake-timer ticks
  // alone can return before it settles on a slower runner; yield the real loop too.
  const realImmediate = (globalThis as unknown as { setImmediate: (cb: () => void) => void })
    .setImmediate;
  async function awaitRecordedPasses(plugin: LogSyncPlugin, count: number): Promise<void> {
    for (let i = 0; i < 2000 && outcomes(plugin).length < count; i++) {
      await vi.advanceTimersByTimeAsync(1);
      await new Promise<void>((resolve) => realImmediate(resolve));
    }
    expect(outcomes(plugin)).toHaveLength(count);
  }

  const DEBOUNCE_MS = 5000;

  function startup(over: Partial<Settings>, state?: unknown) {
    const { plugin, app } = makePlugin(
      persisted({
        settings: {
          ...CONFIGURED,
          firstSyncAcknowledged: true,
          retryAttempts: 0,
          syncSettings: false,
          debounceSeconds: DEBOUNCE_MS / 1000,
          intervalMinutes: 0,
          ...over,
        },
        ...(state === undefined ? {} : { state }),
      })
    );
    const vault = countingVault(app);
    steadyServer();
    return { plugin, app, vault };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs no pass for the vault-load burst while layout is not ready, with startup sync off", async () => {
    const { plugin, app, vault } = startup({ syncOnStartup: false });
    await plugin.onload();

    vaultLoadBurst(app);
    await elapse(DEBOUNCE_MS * 4);

    expect(headCalls()).toBe(0);
    expect(vault.reads).toEqual([]);
    expect(vault.lists).toBe(0);

    // Layout-ready does not start one either: "Sync on startup" off is the user's answer.
    layoutReady(app);
    await elapse(DEBOUNCE_MS * 4);
    expect(headCalls()).toBe(0);
    expect(vault.reads).toEqual([]);
  });

  it("runs exactly one full startup pass, at layout-ready, however long layout takes", async () => {
    const { plugin, app, vault } = startup({ syncOnStartup: true });
    await plugin.onload();

    vaultLoadBurst(app);
    await elapse(DEBOUNCE_MS * 4);
    expect(headCalls()).toBe(0);
    expect(vault.reads).toEqual([]);

    layoutReady(app);
    await elapse(DEBOUNCE_MS * 4);
    await awaitRecordedPasses(plugin, 1);

    // One pass, and it is the full audit: the vault was listed and every file read once.
    expect(headCalls()).toBe(1);
    expect(vault.lists).toBe(1);
    expect([...vault.reads].sort()).toEqual(PATHS);
    expect(outcomes(plugin)).toEqual(["committed"]);
  });

  it("owes a full audit for a change seen before layout-ready, and the next pass pays it", async () => {
    // A state with a discovery inventory, so an ordinary edit could be handled incrementally.
    const state = {
      lastSyncedHead: "01HEAD",
      keyId: null,
      files: Object.fromEntries(
        PATHS.map((p) => [p, { h: "0".repeat(64), size: text(p).byteLength, mtime: 1 }])
      ),
      lines: {},
      // Legacy inventories without remoteOnly force a full scan even with a lost journal.
      remoteOnly: [],
      inventory: Object.fromEntries(
        PATHS.map((p) => [p, { path: p, size: text(p).byteLength, mtime: 1 }])
      ),
    };
    const { plugin, app, vault } = startup({ syncOnStartup: false }, state);
    await plugin.onload();

    // A real change during startup, indistinguishable from the load burst around it.
    vault.content.set("n3.md", text("n3.md", 2));
    vaultLoadBurst(app);
    app.vault.fire("modify", { path: "n3.md" });
    await elapse(DEBOUNCE_MS * 4);
    layoutReady(app);
    await elapse(DEBOUNCE_MS * 4);
    expect(headCalls()).toBe(0);

    await plugin.saveSettings(); // Retiring the engine must not discharge the audit.
    // The first edit after layout-ready runs a pass, and that pass audits the whole vault —
    // including the startup change nobody journaled for it.
    vault.content.set("n0.md", text("n0.md", 2));
    app.vault.fire("modify", { path: "n0.md" });
    await elapse(DEBOUNCE_MS * 2);
    await awaitRecordedPasses(plugin, 1);

    expect(headCalls()).toBe(1);
    expect(vault.lists).toBe(1);
    expect(vault.reads).toContain("n3.md");
    expect(outcomes(plugin)).toEqual(["committed"]);

    // Paid once: a later edit is incremental again and reads only what it names.
    vault.reads.length = 0;
    vault.content.set("n1.md", text("n1.md", 2));
    app.vault.fire("modify", { path: "n1.md" });
    await elapse(DEBOUNCE_MS * 2);
    await awaitRecordedPasses(plugin, 2);
    expect(headCalls()).toBe(2);
    expect(vault.lists).toBe(1);
    expect(vault.reads).toEqual(["n1.md"]);
    expect(outcomes(plugin)).toEqual(["committed", "committed"]);
  });

  it.each(["before", "during", "restart"])("preserves a debounced edit across a rebuild: %s", async when => {
    const { plugin, app } = startup({ syncOnStartup: false });
    await plugin.onload();
    layoutReady(app);
    if (when !== "during") app.vault.fire("modify", { path: "n0.md" });
    plugin.settings.deviceName = "phone";
    const save = plugin.saveSettings();
    if (when === "during") app.vault.fire("modify", { path: "n0.md" });
    await save;
    let active = plugin;
    if (when === "restart") {
      plugin.onunload();
      const next = makePlugin(lastSave(plugin));
      active = next.plugin;
      countingVault(next.app);
      await active.onload();
      layoutReady(next.app);
    }
    await elapse(DEBOUNCE_MS * 2);
    expect(headCalls()).toBe(1);
    await awaitRecordedPasses(active, 1);
    expect(outcomes(active)).toEqual(["committed"]);
  });

  it("does not publish an event on an acknowledged device still awaiting its first policy", async () => {
    const { plugin, app } = startup({ syncOnStartup: false, syncSettings: true }, null);
    requestUrlMock.impl = async () => { throw new Error("policy offline"); };
    await plugin.onload();
    layoutReady(app);
    app.vault.fire("modify", { path: "n0.md" });
    await elapse(DEBOUNCE_MS * 2);
    expect(requestUrlMock.calls).toEqual([expect.objectContaining({ url: `${CONFIGURED.serverUrl}/api/settings` })]);
  });

  it("keeps the periodic timer and the mobile resume from starting a pass before layout-ready", async () => {
    Platform.isMobile = true;
    const { plugin, app } = makePlugin(
      persisted({
        settings: {
          ...CONFIGURED,
          firstSyncAcknowledged: true,
          retryAttempts: 0,
          syncSettings: false,
          syncOnStartup: true,
          intervalMinutes: 3,
          resumeSyncMinutes: 1,
          mobileStatusBar: false,
        },
        lastSuccessAt: Date.now() - 60 * 60_000,
      })
    );
    countingVault(app);
    steadyServer();
    const respond = requestUrlMock.impl!;
    // Keep startup open until the test has checked the first request.
    let release = () => {};
    const gate = new Promise<void>(resolve => (release = resolve));
    requestUrlMock.impl = async req => {
      if ((req as { url: string }).url.endsWith("/api/head")) await gate;
      return respond(req);
    };
    await plugin.onload();

    const tick = live("interval").find((t) => t.ms === 3 * 60_000);
    expect(tick).toBeDefined();
    tick!.fn();
    const resume = (plugin as unknown as { domEvents: { type: string; handler: () => void }[] })
      .domEvents.find((e) => e.type === "visibilitychange");
    expect(resume).toBeDefined();
    resume!.handler();
    await elapse(DEBOUNCE_MS);
    expect(headCalls()).toBe(0);

    layoutReady(app);
    await elapse(DEBOUNCE_MS);
    expect(headCalls()).toBe(1);
    release();
    await awaitRecordedPasses(plugin, 1);

    // Once ready, the timer is an ordinary trigger again.
    tick!.fn();
    await awaitRecordedPasses(plugin, 2);
    expect(headCalls()).toBe(2);
  });

  it("still runs a sync the user starts before layout-ready", async () => {
    const { plugin, vault } = startup({ syncOnStartup: false });
    await plugin.onload();

    const pass = plugin.syncNow();
    await elapse(10);
    await pass;

    expect(headCalls()).toBe(1);
    expect([...vault.reads].sort()).toEqual(PATHS);
  });

  it.each(["create", "modify", "delete", "rename"])(
    "does not let a %s event bypass first-sync consent after layout-ready",
    async (event) => {
      const { plugin, app, vault } = startup(
        { syncOnStartup: true, firstSyncAcknowledged: false },
        null
      );
      await plugin.onload();
      layoutReady(app);
      app.vault.fire(event, { path: "n0.md" }, "old.md");
      await elapse(DEBOUNCE_MS * 2);

      expect(requestUrlMock.calls).toEqual([]);
      expect(vault.reads).toEqual([]);
      expect(vault.lists).toBe(0);
      expect(plugin.settings.firstSyncAcknowledged).toBe(false);
      expect(Modal.shown).toEqual([]);
    }
  );

  it("starts normally when enabled after the workspace is already ready", async () => {
    const { plugin, app, vault } = startup({ syncOnStartup: true });
    // The real API invokes immediately in a running vault, not at a future event.
    app.workspace.onLayoutReady = (callback) => { callback(); };
    await plugin.onload();
    await elapse(DEBOUNCE_MS * 2);
    await awaitRecordedPasses(plugin, 1);

    expect(headCalls()).toBe(1);
    expect([...vault.reads].sort()).toEqual(PATHS);
    expect(outcomes(plugin)).toEqual(["committed"]);

    vault.content.set("n0.md", text("n0.md", 2));
    app.vault.fire("modify", { path: "n0.md" });
    await elapse(DEBOUNCE_MS * 2);
    await awaitRecordedPasses(plugin, 2);
    expect(headCalls()).toBe(2);
    expect(outcomes(plugin)).toEqual(["committed", "committed"]);
  });

  it("does nothing at layout-ready or on a vault event once the plugin has unloaded", async () => {
    const { plugin, app, vault } = startup({ syncOnStartup: true });
    await plugin.onload();
    vaultLoadBurst(app);

    plugin.onunload();
    layoutReady(app);
    app.vault.fire("modify", { path: "n0.md" });
    await elapse(DEBOUNCE_MS * 4);

    expect(headCalls()).toBe(0);
    expect(vault.reads).toEqual([]);
  });
});

describe("vault identity and first-pass policy", () => {
  const other = "https://second.example.dev";
  const fresh = () => makePlugin(persisted({
    state: null, sharedSettings: null,
    settings: { ...CONFIGURED, firstSyncAcknowledged: false, retryAttempts: 0 },
  }));
  const policy = (plain: Record<string, unknown>, rev = 1) => ({
    status: 200, text: "", json: { v: 1, updatedAt: rev, rev, device: "desktop", plain },
  });

  it("parks a token across a mistyped address, including across restart", async () => {
    const { plugin } = makePlugin(persisted());
    await plugin.onload();
    plugin.settings.serverUrl = other;
    await plugin.saveSettings();
    for (const timer of live("timeout")) timer.fn();
    await plugin.syncNow();
    expect(requestUrlMock.calls).toEqual([]);
    expect(lastSave(plugin).settings?.accessToken).toBe("");
    expect(plugin.hasSuspendedToken).toBe(true);
    plugin.onunload();
    const next = makePlugin(lastSave(plugin)).plugin;
    await next.onload();
    next.settings.serverUrl = CONFIGURED.serverUrl;
    await next.saveSettings();
    expect(next.settings.accessToken).toBe(CONFIGURED.accessToken);
    expect(next.hasSuspendedToken).toBe(false);
  });

  it("drops a superseded settings GET before adoption, publication or dispatch", async () => {
    const { plugin, app } = makePlugin(persisted());
    emptyVault(app);
    await plugin.onload();
    let release = () => {};
    const gate = new Promise<void>(resolve => (release = resolve));
    requestUrlMock.impl = async () => { await gate; return policy({ historyLimit: 17 }, 2); };
    const pass = plugin.syncNow();
    await vi.waitFor(() => expect(requestUrlMock.calls).toHaveLength(1));
    plugin.settings.serverUrl = other;
    plugin.settings.accessToken = "second";
    await plugin.saveSettings();
    release();
    await pass;
    expect(plugin.settings.historyLimit).toBe(DEFAULT_SETTINGS.historyLimit);
    expect(requestUrlMock.calls).toHaveLength(1);
    expect(lastSave(plugin).sharedSettings).toBeNull();
  });

  it("does not dispatch a waiting sync through a second setup after its refusal", async () => {
    const { plugin, app } = makePlugin(persisted());
    emptyVault(app);
    await plugin.onload();
    let release = () => {};
    const gate = new Promise<void>(resolve => (release = resolve));
    requestUrlMock.impl = async req => {
      const { url } = req as { url: string };
      if (url.startsWith(CONFIGURED.serverUrl)) await gate;
      if (url.endsWith("/api/settings")) return { status: 404, text: "{}", json: {} };
      return { status: 200, text: "{}", json: { head: null } };
    };
    const pending = plugin.syncNow();
    await vi.waitFor(() => expect(requestUrlMock.calls).toHaveLength(1));
    await plugin.applySetup({ v: 2, mode: "plaintext", name: "phone", token: "new-token", url: other });
    await untilModal();
    answerConfirm(false);
    await flush();
    const before = requestUrlMock.calls.length;
    release();
    await pending;
    expect(requestUrlMock.calls).toHaveLength(before);
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
  });

  it("cannot accept a first-sync question for a different credential", async () => {
    const { plugin, app } = fresh();
    emptyVault(app);
    okServer(null);
    await plugin.onload();
    const pass = plugin.syncNow();
    await untilModal();
    plugin.settings.accessToken = "replacement";
    await plugin.saveSettings();
    answerConfirm(true);
    await pass;
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
  });

  it("checks retirement again after the save checkpoint", async () => {
    const { plugin, app } = makePlugin(persisted());
    vaultWithANote(app);
    okServer();
    await plugin.onload();
    const spy = vi.spyOn(SyncDiagnostics.prototype, "checkpoint");
    let change: Promise<void> | undefined;
    spy.mockImplementation(async (_token, phase) => {
      if (phase === "save" && !change) {
        plugin.settings.serverUrl = other;
        change = plugin.saveSettings();
      }
      await Promise.resolve();
    });
    try {
      await plugin.syncNow();
      expect(change).toBeDefined();
      await change;
      expect(lastSave(plugin).stateServerUrl).toBe(other);
      expect(lastSave(plugin).state).toBeNull();
      expect(plugin.hasSyncedSnapshot).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("asks about the effective direction and repeats after consequential policy changes", async () => {
    const { plugin, app } = fresh();
    emptyVault(app);
    let rev = 1;
    requestUrlMock.impl = async () => rev === 1 ? policy({ syncMode: "push-only" }) :
      policy({ syncMode: "two-way", conflictMode: "largest" }, rev);
    await plugin.onload();
    const pass = plugin.syncNow();
    await untilModal();
    expect(lastModal().opts?.body).toEqual(expect.arrayContaining([expect.stringMatching(/only uploads/)]));
    rev++;
    answerConfirm(true);
    await vi.waitFor(() => expect(Modal.shown).toHaveLength(2));
    expect(lastModal().opts?.title).toMatch(/download/i);
    answerConfirm(false);
    await pass;
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
  });

  it("does not promise to keep both versions under the largest policy", async () => {
    const { plugin, app } = fresh();
    vaultWithANote(app);
    requestUrlMock.impl = async () => policy({ conflictMode: "largest" });
    await plugin.onload();
    const pass = plugin.syncNow();
    await untilModal();
    expect(String(lastModal().opts?.body)).toMatch(/largest/i);
    expect(String(lastModal().opts?.body)).not.toMatch(/kept on both sides/);
    answerConfirm(false);
    await pass;
  });

  it("does not publish defaults from an unrelated settings edit before a first read", async () => {
    const { plugin } = fresh();
    await plugin.onload();
    plugin.settings.deviceName = "phone";
    await plugin.saveSettings();
    for (const timer of live("timeout")) timer.fn();
    await flush();
    expect(requestUrlMock.calls).toEqual([]);
  });

  it("reads a winning settings revision instead of writing over it", async () => {
    const { plugin } = makePlugin(persisted());
    let puts = 0;
    requestUrlMock.impl = async req => {
      if ((req as { method: string }).method === "PUT") {
        puts++;
        return { status: 409, text: JSON.stringify({ error: { code: "stale_revision" }, rev: 2 }) };
      }
      return policy({ historyLimit: 29 }, 2);
    };
    await plugin.onload();
    plugin.settings.historyLimit = 80;
    await plugin.saveSettings();
    for (const timer of live("timeout")) timer.fn();
    await flush();
    expect(puts).toBe(1);
    expect(plugin.settings.historyLimit).toBe(29);
  });

  it("waits for policy even when the first GET fails", async () => {
    const { plugin, app } = fresh();
    emptyVault(app);
    requestUrlMock.impl = async () => { throw new Error("offline"); };
    await plugin.onload();
    const pass = plugin.syncNow();
    await flush();
    if (Modal.shown.length) answerConfirm(true);
    await pass;
    expect(requestUrlMock.calls).toHaveLength(1);
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
    expect(Notice.shown.join()).toContain("offline");
  });

  it("does not treat an interrupted download as permission to publish on restart", async () => {
    const { plugin, app } = fresh();
    emptyVault(app);
    okServer(null);
    const serve = requestUrlMock.impl!;
    let release = () => {};
    const held = new Promise<void>(resolve => (release = resolve));
    requestUrlMock.impl = async req => {
      if ((req as { url: string }).url.endsWith("/api/head")) await held;
      return serve(req);
    };
    await plugin.onload();
    const pass = plugin.syncNow();
    await untilModal();
    answerConfirm(true);
    await vi.waitFor(() => expect(requestUrlMock.calls).toContainEqual(expect.objectContaining({
      url: `${CONFIGURED.serverUrl}/api/head`,
    })));
    const interrupted = lastSave(plugin);
    plugin.onunload();
    release();
    await pass;
    const next = makePlugin(interrupted);
    await next.plugin.onload();
    expect(next.plugin.settings.firstSyncAcknowledged).toBe(false);
  });

  it("reports an emptiness scan that could not finish", async () => {
    const { plugin, app } = fresh();
    okServer(null);
    app.vault.adapter = { list: async () => { throw new Error("vanished"); } };
    await plugin.onload();
    await plugin.syncNow();
    expect(Notice.shown.join()).toContain("vanished");
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
  });

  it("does not spend an acknowledgement the device failed to save", async () => {
    const { plugin, app } = fresh();
    emptyVault(app);
    await plugin.onload();
    plugin.settings.syncSettings = false;
    await plugin.saveSettings();
    const pass = plugin.syncNow();
    await untilModal();
    vi.spyOn(plugin, "saveData").mockRejectedValueOnce(new Error("disk full"));
    answerConfirm(true);
    await pass;
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
    expect(Notice.shown.join()).toContain("disk full");
  });
});

it("states the actual deletion and conflict rules for nonempty continuity decisions", () => {
  for (const reason of ["replaced", "truncated", "unauthenticated", "limit"] as const) {
    expect(continuityBody({ head: "01NEW", lastHead: "01OLD", walked: 1, alreadyApplied: 0, reason }))
      .toContain("Continuing merges the remote in the ordinary way, and that can change and delete files here. " +
        "You are asked first only when it would delete a large part of the vault, and a file that cannot " +
        "be merged follows your conflict setting.");
  }
});

// The settings page and the windows, against the connection they were opened for.
//
// A window reads part of the connection when it opens and acts when it is answered, and a setup
// link can replace the address, the token, the key and the mode in between. Every test here
// drives the real plugin and the real page or window, changes the connection while something is
// open, and then asserts on the settings, on what was saved and on what the user was told.
import { beforeEach, describe, expect, it, vi } from "vitest";
import LogSyncPlugin, {
  ApplySetupModal,
  DEFAULT_SETTINGS,
  DeviceSetupModal,
  type LogSyncSettingTab,
  type Settings,
} from "../src/main";
import { VaultCrypto, generateMasterKey, generateVaultSalt } from "../src/crypto";
import { parseSetupText, type SetupPayload } from "../src/setup-link";
import type { ConflictInfo } from "../src/sync";
import { buildManifest } from "../src/types";
import {
  type FakeElement,
  LifecycleApp,
  Modal,
  Notice,
  type Setting,
  requestUrlMock,
} from "./obsidian-fake";

const CHANGED =
  "R2DO Sync: the connection changed while this was open, so nothing was done. Open it again.";
const PARKED =
  "The server address changed, so this device sends nothing until you enter the token for the " +
  "new address. Put the old address back and its token returns.";

const FIRST = "https://first.example.dev";
const SECOND = "https://second.example.dev";
const KEY = generateMasterKey();
const SALT = generateVaultSalt();

/** The vault that a setup link moves this device to while something is open. */
const LINK: SetupPayload = {
  v: 2,
  mode: "encrypted",
  url: SECOND,
  token: "second-token",
  name: "moved",
  key: generateMasterKey(),
  vaultSalt: generateVaultSalt(),
};

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await flush();
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** An empty vault on the server, with no shared settings. */
function emptyServer(): void {
  requestUrlMock.impl = async (req) => {
    const { url } = req as { url: string };
    if (url.endsWith("/api/head")) return { status: 200, text: '{"head":null}', json: { head: null } };
    return { status: 404, text: "{}", json: { error: { code: "not_found", message: "none" } } };
  };
}

function install(app: LifecycleApp, files: Map<string, string>): void {
  const bytes = (path: string) => new TextEncoder().encode(files.get(path) ?? "");
  app.vault.adapter = {
    list: async (folder: string) => ({ files: folder === "" ? [...files.keys()] : [], folders: [] }),
    stat: async (path: string) =>
      files.has(path) ? { type: "file", size: bytes(path).byteLength, mtime: 1 } : null,
    readBinary: async (path: string) => bytes(path).buffer,
    writeBinary: async (path: string, data: ArrayBuffer) => {
      files.set(path, new TextDecoder().decode(new Uint8Array(data)));
    },
    mkdir: async () => {},
    trashSystem: async () => false,
    trashLocal: async (path: string) => {
      files.delete(path);
    },
  } as never;
}

async function boot(
  settings: Partial<Settings> = {},
  extra: Record<string, unknown> = {},
  files = new Map([["note.md", "mine\n"]])
): Promise<LogSyncPlugin> {
  const app = new LifecycleApp();
  install(app, files);
  const plugin = new LogSyncPlugin(app as never, { id: "cloudflare-rdo-sync", name: "R2DO Sync" } as never);
  (plugin as unknown as { persisted: unknown }).persisted = {
    settings: {
      ...DEFAULT_SETTINGS,
      serverUrl: FIRST,
      accessToken: "first-token",
      deviceName: "laptop",
      masterKey: KEY,
      vaultSalt: SALT,
      masterKeyBackedUp: true,
      firstSyncAcknowledged: true,
      retryAttempts: 0,
      ...settings,
    },
    state: null,
    ...extra,
  };
  await plugin.onload();
  return plugin;
}

/** Applies the link and dismisses the first-sync question that follows it. */
async function moveToSecond(plugin: LogSyncPlugin): Promise<void> {
  const open = Modal.shown.length;
  await plugin.applySetup(LINK);
  await until(() => Modal.shown.length > open, "the first-sync question of the second vault");
  Modal.shown.at(-1)!.close();
  await flush();
  Notice.shown.length = 0;
}

function expectSecondUntouched(plugin: LogSyncPlugin): void {
  expect(plugin.settings).toMatchObject({
    serverUrl: SECOND,
    accessToken: LINK.token,
    deviceName: LINK.name,
    encryptionMode: "encrypted",
    masterKey: LINK.mode === "encrypted" ? LINK.key : "",
    masterKeyBackedUp: true,
  });
}

function bodyOf(modal: Modal): FakeElement {
  return modal.contentEl as unknown as FakeElement;
}

function buttonIn(modal: Modal, text: string) {
  const found = bodyOf(modal).log.rows.flatMap((r) => r.buttons).find((b) => b.text === text);
  if (found === undefined) throw new Error(`no "${text}" button`);
  return found;
}

/** Types the phrase where one is asked for, then presses the confirming button. */
async function confirm(modal: Modal, text = "Confirm", phrase?: string): Promise<void> {
  if (phrase !== undefined) bodyOf(modal).log.rows[0].texts[0].change(phrase);
  await (buttonIn(modal, text).click() as Promise<void>);
  await flush();
}

function pageOf(plugin: LogSyncPlugin) {
  const tab = (plugin as unknown as { settingTabs: LogSyncSettingTab[] }).settingTabs[0];
  const log = () => (tab.containerEl as unknown as FakeElement).log;
  const row = (name: string): Setting => {
    const found = log().rows.find((r) => r.rendered.name === name);
    if (found === undefined) throw new Error(`the page has no "${name}" row`);
    return found;
  };
  return {
    tab,
    log,
    row,
    text: (name: string) => row(name).texts[0],
    press: (name: string, button: string) => row(name).buttons.find((b) => b.text === button)!.click(),
    /** Types into a field without leaving it. */
    type: (name: string, value: string) => void row(name).texts[0].change(value),
    enter: (name: string, value: string) => {
      row(name).texts[0].change(value);
      row(name).texts[0].inputEl.fire("blur");
    },
  };
}

beforeEach(() => {
  let id = 1;
  const timer = () => id++;
  Object.assign(globalThis, {
    window: { setInterval: timer, clearInterval: () => {}, setTimeout: timer, clearTimeout: () => {} },
    document: {
      visibilityState: "visible",
      createElementNS: (_ns: string, tagName: string) => ({ tagName, setAttribute() {}, appendChild() {} }),
    },
  });
  Notice.shown.length = 0;
  Modal.shown.length = 0;
  requestUrlMock.calls.length = 0;
  emptyServer();
});

describe("a changed server address on the settings page", () => {
  it("keeps the address in reach, empties the token and brings it back with the address", async () => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    const sections = [...page.log().headings];
    const ordinary = page.row("Access token").rendered.desc;

    page.enter("Server URL", SECOND);
    await flush();

    expect(page.log().headings).toEqual(sections);
    expect(page.text("Server URL").getValue()).toBe(SECOND);
    expect(page.text("Access token").getValue()).toBe("");
    expect(page.row("Access token").rendered.desc).toBe(PARKED);

    page.enter("Server URL", FIRST);
    await flush();

    expect(page.text("Access token").getValue()).toBe("first-token");
    expect(page.row("Access token").rendered.desc).toBe(ordinary);
    expect(plugin.settings.accessToken).toBe("first-token");
  });

  it("shows the same page when the token was parked before a restart", async () => {
    const plugin = await boot({ serverUrl: SECOND }, { stateServerUrl: FIRST });
    const page = pageOf(plugin);
    page.tab.display();

    expect(page.log().headings).toContain("Connection");
    expect(page.log().headings).not.toContain("Set up sync");
    expect(page.text("Access token").getValue()).toBe("");
    expect(page.row("Access token").rendered.desc).toBe(PARKED);
  });

  it("takes the new address's own token without calling the page outdated", async () => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    page.enter("Server URL", SECOND);
    await flush();
    page.enter("Access token", "second-token");
    await flush();
    page.enter("Debounce (seconds)", "9");
    await flush();

    expect(plugin.settings).toMatchObject({
      serverUrl: SECOND, accessToken: "second-token", debounceSeconds: 9,
    });
    expect(page.row("Access token").rendered.desc).not.toBe(PARKED);
    expect(Notice.shown).not.toContain(CHANGED);
  });

  it("does not leave the old token under the new address while a running pass winds down", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const plugin = await boot({ encryptionMode: "plaintext", masterKey: "", syncSettings: false });
    requestUrlMock.impl = async () => {
      await gate;
      return { status: 200, text: '{"head":null}', json: { head: null } };
    };
    const pass = plugin.syncNow();
    await until(() => requestUrlMock.calls.length > 0, "the pass to reach the server");
    const page = pageOf(plugin);
    page.tab.display();

    page.enter("Server URL", SECOND);

    expect(page.text("Access token").getValue()).toBe("");
    release();
    await pass;
  });

  it("still gives a device that never had a connection the first-run form", async () => {
    const plugin = await boot({ serverUrl: "", accessToken: "" });
    const page = pageOf(plugin);
    page.tab.display();
    expect(page.log().headings).toContain("Set up sync");
    expect(page.log().headings).not.toContain("Connection");
  });
});

describe("windows opened for an earlier connection", () => {
  it.each(["Show setup link", "Show QR"])("does not export a mixed setup link: %s", async (button) => {
    const plugin = await boot();
    const modal = new DeviceSetupModal(plugin.app, plugin) as unknown as Modal;
    modal.open();
    const content = bodyOf(modal);
    const pressed = buttonIn(modal, button);
    await moveToSecond(plugin);

    pressed.click();

    expect(content.children.flatMap((c) => c.children).some((c) => c.cls === "r2do-secret" || c.tag === "svg")).toBe(false);
    expect(Notice.shown).toEqual([CHANGED]);
    expect(modal.opened).toBe(false);
  });

  it("exports the connection it was opened for while that is still the connection", async () => {
    const plugin = await boot();
    const modal = new DeviceSetupModal(plugin.app, plugin) as unknown as Modal;
    modal.open();
    buttonIn(modal, "Show setup link").click();
    const link = bodyOf(modal).children.flatMap((c) => c.children).find((c) => c.cls === "r2do-secret");
    expect(parseSetupText(link!.value)).toMatchObject({ url: FIRST, token: "first-token", key: KEY });
  });

  it("applies one of two setup links that were open together, not both", async () => {
    const plugin = await boot();
    const other: SetupPayload = { v: 2, mode: "plaintext", url: FIRST, token: "third", name: "third" };
    const stale = new ApplySetupModal(plugin.app, plugin, other) as unknown as Modal;
    stale.open();
    await moveToSecond(plugin);

    await confirm(stale, "Apply");

    expectSecondUntouched(plugin);
    expect(Notice.shown).toEqual([CHANGED]);
  });

  it.each(["connection", "draft"])("does not finish a join after a change to the %s during proof", async change => {
    const crypto = await VaultCrypto.fromText(KEY);
    const manifest = await buildManifest({
      crypto, parent: null, device: "desktop", blobs: [], files: {}, id: "01J0AAAAAAAAAAAAAAAAAAAAAA",
      createdAt: "2026-08-20T00:00:00.000Z",
    });
    const plugin = await boot({ serverUrl: "", accessToken: "", masterKey: "", vaultSalt: "" });
    requestUrlMock.impl = async (req) => {
      const { url } = req as { url: string };
      const answer = (json: unknown) => ({ status: 200, text: JSON.stringify(json), json });
      if (!url.startsWith(FIRST)) return answer({ head: null });
      if (url.endsWith("/api/head")) return answer({ head: manifest.id });
      if (url.includes("/api/manifests/")) return answer(manifest);
      return { status: 404, text: "{}", json: { error: { code: "not_found", message: "none" } } };
    };
    const page = pageOf(plugin);
    page.tab.display();
    page.type("Server URL", FIRST);
    page.type("Access token", "first-token");
    page.press("Check the vault", "Check");
    await until(() => page.log().rows.some((r) => r.rendered.name === "Master key"), "the probe");
    page.type("Master key", KEY);
    const join = page.log().rows.flatMap((r) => r.buttons).find((b) => b.text === "Join this vault")!;

    // The proof has begun and has not answered yet.
    if (change === "draft") {
      const proof = vi.spyOn(VaultCrypto.prototype, "decryptJson");
      try {
        join.click();
        page.type("Access token", "replacement");
        await until(() => proof.mock.calls.length > 0, "proof");
        await proof.mock.results[0].value;
        await flush();
        expect(plugin.settings.serverUrl).toBe("");
        expect((plugin as unknown as { saves: unknown[] }).saves).toEqual([]);
      } finally {
        proof.mockRestore();
        plugin.onunload();
      }
      return;
    }
    join.click();
    await plugin.applySetup(LINK);
    await until(() => Notice.shown.includes(CHANGED), "the join to be refused");

    expectSecondUntouched(plugin);
  });

  it("does not turn off encryption for another vault", async () => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    page.press("Turn off encryption", "Use plaintext");
    const question = Modal.shown.at(-1)!;
    await moveToSecond(plugin);

    await confirm(question, "Confirm", "REKEY");

    expectSecondUntouched(plugin);
    expect(Notice.shown).toEqual([CHANGED]);
  });

  it("does not replace another vault's key after the question about this one", async () => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    page.press("Vault master key", "Generate");
    const question = Modal.shown.at(-1)!;
    await moveToSecond(plugin);
    const open = Modal.shown.length;

    await confirm(question, "Replace the key");

    expectSecondUntouched(plugin);
    expect(Modal.shown).toHaveLength(open);
    expect(Notice.shown).toEqual([CHANGED]);
  });

  it("does not offer a key derived for an earlier vault to the next one", async () => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    page.press("Vault master key", "Set from passphrase");
    const window = Modal.shown.at(-1)!;
    const rows = bodyOf(window).log.rows;
    rows[0].texts[0].change("a long and unique passphrase");
    rows[1].texts[0].change("a long and unique passphrase");
    await moveToSecond(plugin);
    const open = Modal.shown.length;

    await (buttonIn(window, "Derive key").click() as Promise<void>);

    expectSecondUntouched(plugin);
    expect(Modal.shown).toHaveLength(open);
    expect(Notice.shown).toEqual([CHANGED]);
  }, 30_000);

  it("does not acknowledge a backup for another vault's key", async () => {
    // The window that opens by itself for a key nobody has saved yet.
    const plugin = await boot({ masterKeyBackedUp: false });
    const window = Modal.shown.at(-1)!;
    await plugin.applySetup(LINK, { backedUp: false });
    Notice.shown.length = 0;

    await confirm(window, "I saved it");

    expect(plugin.settings).toMatchObject({ serverUrl: SECOND, masterKeyBackedUp: false });
    expect(Notice.shown).toEqual([CHANGED]);
    expect(window.opened).toBe(false);
  });

  it("does not adopt a staged key whose backup was confirmed for an earlier vault", async () => {
    const plugin = await boot();
    plugin.requestEncryptionTarget("encrypted", generateMasterKey(), SALT);
    const window = Modal.shown.at(-1)!;
    await moveToSecond(plugin);

    await confirm(window, "I saved it");

    expectSecondUntouched(plugin);
    expect(Notice.shown).toEqual([CHANGED]);
    expect(window.opened).toBe(false);
  });

  it("says that closing the backup window drops a key change", async () => {
    const plugin = await boot();
    const { encryptionMode, masterKey } = plugin.settings;
    plugin.requestEncryptionTarget("encrypted", generateMasterKey(), SALT);
    const window = Modal.shown.at(-1)!;
    expect(bodyOf(window).texts().join(" ")).toContain("If you close this window, the vault stays as it is");

    window.close();

    expect(plugin.settings).toMatchObject({ encryptionMode, masterKey });
    expect(Notice.shown).toEqual(["R2DO Sync: the encryption of this vault was not changed."]);
  });

  it("says that an approved first sync did not start, because the vault is another one", async () => {
    const plugin = await boot({ firstSyncAcknowledged: false });
    const pass = plugin.syncNow();
    await until(() => Modal.shown.length > 0, "the first-sync question");
    const question = Modal.shown[0];
    await moveToSecond(plugin);

    await confirm(question, "I have a backup — sync");
    await pass;

    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
    expect(Notice.shown).toEqual([CHANGED]);
  });

  it.each([
    ["the mass-change guard", "protectPercent", "Turn it off", undefined],
    ["overwriting conflicts", "conflictMode", "Confirm", undefined],
    ["the configuration folder", "syncConfigDir", "Confirm", "SYNC CONFIG"],
  ] as const)("does not carry an answer about %s to another vault", async (_what, key, button, phrase) => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    if (key === "protectPercent") page.enter("Ask before large changes (%)", "100");
    if (key === "conflictMode") void page.row("Conflict handling").dropdowns[0].change("newest");
    if (key === "syncConfigDir") void page.row("Sync Obsidian configuration directory").toggles[0].change(true);
    const question = Modal.shown.at(-1)!;
    await moveToSecond(plugin);

    await confirm(question, button, phrase);

    expect(plugin.settings[key]).toBe(DEFAULT_SETTINGS[key]);
    expect(Notice.shown).toEqual([CHANGED]);
    expect(page.text("Server URL").getValue()).toBe(SECOND);
  });
});

describe("settings fields staged for an earlier connection", () => {
  it.each([
    ["Server URL", "https://third.example.dev"],
    ["Access token", "third-token"],
    ["Device name", "renamed"],
    ["Vault master key", generateMasterKey()],
    ["Exclude globs", "private/**"],
    ["Only sync matching paths", "notes/**"],
    ["Debounce (seconds)", "42"],
  ])("refuses %s and shows the current connection instead", async (name, value) => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    page.type(name, value);
    const field = page.text(name);
    await moveToSecond(plugin);
    const before = structuredClone(plugin.settings);
    const open = Modal.shown.length;

    field.inputEl.fire("blur");
    await flush();

    expect(plugin.settings).toEqual(before);
    expect(Modal.shown).toHaveLength(open);
    expect(Notice.shown).toEqual([CHANGED]);
    expect(page.text("Server URL").getValue()).toBe(SECOND);
    expect(page.text("Access token").getValue()).toBe(LINK.token);
    expect(page.text(name).getValue()).not.toBe(value);

    // The page is current again, so the same edit made now is meant for this vault.
    page.enter("Debounce (seconds)", "7");
    await flush();
    expect(plugin.settings.debounceSeconds).toBe(7);
  });

  it("refuses it when the page closes, too", async () => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    page.type("Exclude globs", "private/**");
    await moveToSecond(plugin);

    page.tab.hide();
    await flush();

    expect(plugin.settings.excludes).toBe(DEFAULT_SETTINGS.excludes);
    expect(Notice.shown).toEqual([CHANGED]);
  });

  it("follows a change of connection by itself when nothing is being edited", async () => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    await moveToSecond(plugin);

    expect(page.text("Server URL").getValue()).toBe(SECOND);
    page.enter("Debounce (seconds)", "7");
    await flush();
    expect(plugin.settings.debounceSeconds).toBe(7);
    expect(Notice.shown).toEqual([]);
  });

  it("does not take a rule that arrived from another device for an edit", async () => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    plugin.settings.excludes = "from-another-device/**";
    plugin.settings.onlyPaths = "shared/**";

    page.tab.hide();
    await flush();

    expect(plugin.settings).toMatchObject({ excludes: "from-another-device/**", onlyPaths: "shared/**" });
  });
});

describe("the first-sync question", () => {
  const RECONCILES =
    "This device has just been connected to this vault, so the first pass reconciles two collections " +
    "of real files: everything the remote holds is merged into this vault, and everything here " +
    "is published.";
  const DOWNLOADS =
    "This device only downloads. The first pass writes everything the remote holds into this " +
    "vault and publishes nothing from here.";
  const COPY =
    "opy of this vault is the only thing that makes a bad first pass fully undoable. Make one now " +
    "if you have not.";
  const overwrites = (mode: string) =>
    `This vault is set to keep the ${mode} version when a note cannot be merged, and the other ` +
    `version is overwritten. A c${COPY}`;
  const UPLOADS =
    "This device only uploads. The first pass publishes everything here and writes nothing into " +
    "this vault. Where the remote holds a different version of a file, that version is kept in " +
    "the vault's snapshot beside yours.";

  /** The paragraphs of the question, as the window shows them. */
  async function asked(settings: Partial<Settings>): Promise<string[]> {
    const plugin = await boot({ firstSyncAcknowledged: false, syncSettings: false, ...settings });
    const pass = plugin.syncNow();
    await until(() => Modal.shown.length > 0, "the first-sync question");
    const modal = Modal.shown[0];
    const { headings, paragraphs, rows } = bodyOf(modal).log;
    expect(headings).toEqual(["Back up this vault before the first sync"]);
    expect(rows.flatMap((r) => r.buttons).map((b) => b.text)).toEqual(["I have a backup — sync", "Not yet"]);
    const shown = [...paragraphs];
    modal.close();
    await pass;
    expect(shown.at(-2)).toBe(`This first sync is with the server at ${FIRST}.`);
    expect(shown.at(-1)).toContain("Keeping your own backups is yours to do");
    return shown.slice(0, -2);
  }

  it.each<[string, Partial<Settings>, string]>([
    ["two-way", {}, `${RECONCILES} Notes that cannot be merged are kept on both sides, but a c${COPY}`],
    ["two-way, newest", { conflictMode: "newest" }, `${RECONCILES} ${overwrites("newest")}`],
    ["two-way, largest", { conflictMode: "largest" }, `${RECONCILES} ${overwrites("largest")}`],
    [
      "pull-only",
      { syncMode: "pull-only" },
      `${DOWNLOADS} Notes that cannot be merged are kept in both versions, but a c${COPY}`,
    ],
    ["pull-only, newest", { syncMode: "pull-only", conflictMode: "newest" }, `${DOWNLOADS} ${overwrites("newest")}`],
    [
      "two-way, notes stay apart",
      { firstSyncNotes: "conflict" },
      `${RECONCILES} Notes that differ are not combined: both versions are kept, but a c${COPY}`,
    ],
    [
      "two-way, notes stay apart, newest",
      { firstSyncNotes: "conflict", conflictMode: "newest" },
      `${RECONCILES} This vault is set to keep the newest version of a note that differs, and the ` +
        `other version is overwritten. A c${COPY}`,
    ],
    ["push-only, notes stay apart", { syncMode: "push-only", firstSyncNotes: "conflict" }, UPLOADS],
    ["push-only", { syncMode: "push-only" }, UPLOADS],
    ["push-only, largest", { syncMode: "push-only", conflictMode: "largest" }, UPLOADS],
  ])("describes what the pass will do: %s", async (_name, settings, paragraph) => {
    expect(await asked(settings)).toEqual([paragraph]);
  });

  it.each<[string, Partial<Settings>, string[]]>([
    ["an allow-list", { onlyPaths: "notes/**\n\nwork/**\n" }, ["Only these paths sync: notes/**, work/**."]],
    ["excludes", { excludes: ".trash/**\nprivate/**" }, ["These paths are left out: .trash/**, private/**."]],
    ["the configuration folder", { syncConfigDir: true }, ["The Obsidian configuration folder syncs too."]],
    [
      "all three",
      { onlyPaths: "notes/**", excludes: "private/**", syncConfigDir: true },
      [
        "Only these paths sync: notes/**. These paths are left out: private/**. Of the Obsidian " +
          "configuration folder, only what these paths allow syncs.",
      ],
    ],
    ["the default excludes with a trailing line", { excludes: ".trash/**\n" }, []],
    ["no excludes at all", { excludes: "" }, []],
  ])("adds the scope in one paragraph, only where it was changed: %s", async (_name, settings, scope) => {
    expect((await asked({ syncMode: "push-only", ...settings })).slice(1)).toEqual(scope);
  });
});

describe("a conflict that changed after its window opened", () => {
  const COPY = "note.conflict-other-2026-08-14-1200.md";
  const CHANGED_PAIR =
    "One of these files changed after this window opened, so nothing was resolved. Open the " +
    "conflicts again to see the current versions.";
  const info: ConflictInfo = {
    path: "note.md", copy: COPY, kept: "ours",
    ours: { mtime: 2, size: 5 }, theirs: { mtime: 1, size: 7 },
  };

  async function review(files: Map<string, string>) {
    const plugin = await boot({}, { lastConflicts: [info] }, files);
    await plugin.openConflictReview();
    return { plugin, modal: Modal.shown.at(-1)! };
  }

  it.each(["note.md", COPY])("says so and leaves both files alone: %s", async (path) => {
    const files = new Map([["note.md", "mine\n"], [COPY, "theirs\n"]]);
    const { plugin, modal } = await review(files);
    files.set(path, "edited meanwhile\n");
    const before = new Map(files);

    await confirm(modal, "Other device");

    expect(files).toEqual(before);
    expect(plugin.lastConflicts).toHaveLength(1);
    expect(Notice.shown.at(-1)).toBe(`R2DO Sync could not resolve note.md: ${CHANGED_PAIR}`);
  });

  it("checks the trash target last when the retained note takes time to read", async () => {
    const files = new Map([["note.md", "mine"], [COPY, "theirs"]]);
    const { plugin, modal } = await review(files);
    const adapter = plugin.app.vault.adapter;
    let fallback = false;
    adapter.trashSystem = async () => {
      fallback = true;
      return false;
    };
    adapter.readBinary = async path => {
      if (path === "note.md" && fallback) files.set(COPY, "late edit");
      return new TextEncoder().encode(files.get(path)).buffer;
    };
    await confirm(modal, "This device");
    expect(files.get(COPY)).toBe("late edit");
    expect(plugin.lastConflicts).toHaveLength(1);
    expect(Notice.shown.at(-1)).toContain(CHANGED_PAIR);
  });

  it("explains why an old conflict window stopped", async () => {
    const { plugin, modal } = await review(new Map([["note.md", "mine"], [COPY, "theirs"]]));
    await moveToSecond(plugin);
    await confirm(modal, "Other device");
    expect(Notice.shown.at(-1)).toContain("the connection changed while this was open. Open it again.");
  });

  it("does not claim that nothing was resolved once one of the files was written", async () => {
    const files = new Map([["note.md", "mine\n"], [COPY, "theirs\n"]]);
    const { modal } = await review(files);
    // The copy is edited between the write of the note and the removal of the copy.
    const set = files.set.bind(files);
    files.set = (path, text) => {
      set(path, text);
      return path === "note.md" ? set(COPY, "edited meanwhile\n") : files;
    };

    await confirm(modal, "Other device");

    expect(files.get("note.md")).toBe("theirs\n");
    expect(files.get(COPY)).toBe("edited meanwhile\n");
    expect(Notice.shown.at(-1)).toContain("changed on disk");
    expect(Notice.shown.at(-1)).not.toContain("nothing was resolved");
  });

  it("does not claim a change for files that could not be read when the window opened", async () => {
    const files = new Map([["note.md", "mine\n"], [COPY, "theirs\n"]]);
    const plugin = await boot({}, { lastConflicts: [info] }, files);
    const get = files.get.bind(files);
    files.get = () => { throw new Error("busy"); };
    await plugin.openConflictReview();
    files.get = get;

    await confirm(Modal.shown.at(-1)!, "Other device");

    expect(files.get("note.md")).toBe("mine\n");
    expect(Notice.shown.at(-1)).toContain("could not resolve");
    expect(Notice.shown.at(-1)).not.toContain("after this window opened");
  });
});

describe("connection ownership", () => {
  const fresh = () => boot({ serverUrl: "", accessToken: "", masterKey: "", vaultSalt: "" });

  it("keeps a first-run token only at its typed address", async () => {
    const page = pageOf(await fresh());
    page.tab.display();
    page.type("Server URL", FIRST);
    page.type("Access token", "first-token");
    page.type("Server URL", SECOND);
    page.press("Check the vault", "Check");
    await flush();
    expect(requestUrlMock.calls).toEqual([]);
    expect(page.text("Access token").getValue()).toBe("");
    page.type("Server URL", FIRST);
    expect(page.text("Access token").getValue()).toBe("first-token");
  });

  it("stops a superseded draft between the head and settings requests", async () => {
    const page = pageOf(await fresh());
    page.tab.display();
    page.type("Server URL", FIRST);
    page.type("Access token", "first-token");
    page.press("Check the vault", "Check");
    page.type("Access token", "another-token");
    await flush();
    expect(requestUrlMock.calls).toHaveLength(1);
  });

  it.each(["Show setup link", "Show QR"])("refuses %s after a manual address change and reload", async button => {
    const plugin = await boot();
    plugin.settings.serverUrl = SECOND;
    await plugin.saveSettings();
    plugin.settings.accessToken = "new-token";
    await plugin.saveSettings();
    plugin.onunload();
    const next = await boot({}, (plugin as unknown as { persisted: Record<string, unknown> }).persisted);
    const modal = new DeviceSetupModal(next.app, next) as unknown as Modal;
    modal.open();
    buttonIn(modal, button).click();
    expect(bodyOf(modal).children.flatMap(c => c.children).some(c => c.cls === "r2do-secret" || c.tag === "svg")).toBe(false);
    expect(Notice.shown).toContain("This device has not synced with this server yet, so its master key may belong to another vault. Sync once, then try again.");
  });

  it("shares the key once the corrected address has a snapshot under it", async () => {
    const plugin = await boot({ syncSettings: false });
    plugin.settings.serverUrl = SECOND;
    plugin.settings.accessToken = "replacement";
    await plugin.saveSettings();
    const serve = requestUrlMock.impl!;
    requestUrlMock.impl = async req => {
      const { url, body } = req as { url: string; body: string };
      if (url.endsWith("/api/blobs/check")) return { status: 200, json: { missing: [] }, text: "{}" };
      if (url.endsWith("/api/commit")) return { status: 200, json: { head: JSON.parse(body).manifest.id }, text: "{}" };
      return serve(req);
    };
    const pass = plugin.syncNow();
    await until(() => Modal.shown.length > 0, "first question");
    await confirm(Modal.shown[0], "I have a backup — sync");
    await pass;
    expect(plugin.hasSyncedSnapshot).toBe(true);
    const modal = new DeviceSetupModal(plugin.app, plugin) as unknown as Modal;
    modal.open();
    buttonIn(modal, "Show setup link").click();
    const link = bodyOf(modal).children.flatMap(c => c.children).find(c => c.cls === "r2do-secret");
    expect(parseSetupText(link!.value)).toMatchObject({ url: SECOND, token: "replacement", key: KEY });
  });

  it.each(["Sync direction", "Test connection"])("rejects stale page actions: %s", async name => {
    const plugin = await boot();
    const page = pageOf(plugin);
    page.tab.display();
    page.type("Device name", "pending");
    const row = page.row(name);
    await moveToSecond(plugin);
    const calls = requestUrlMock.calls.length;
    const before = structuredClone(plugin.settings);
    if (name === "Sync direction") await row.dropdowns[0].change("push-only");
    else await row.buttons[0].click();
    expect(requestUrlMock.calls).toHaveLength(calls);
    expect(plugin.settings).toEqual(before);
    expect(Notice.shown).toEqual([CHANGED]);
  });

  it.each(["policy recheck", "acknowledgement save"])("asks again when a local note appears during %s", async when => {
    const files = new Map<string, string>();
    const plugin = await boot({ firstSyncAcknowledged: false, syncSettings: true }, {}, files);
    if (when === "acknowledgement save") {
      const save = plugin.saveData.bind(plugin);
      plugin.saveData = async (data: { settings: Settings }) => {
        if (data.settings.firstSyncAcknowledged) files.set("mine.md", "hello");
        await save(data);
      };
    }
    let reads = 0;
    const serve = requestUrlMock.impl!;
    requestUrlMock.impl = async req => {
      if ((req as { url: string }).url.endsWith("/api/settings")) {
        if (when === "policy recheck" && ++reads === 2) files.set("mine.md", "hello");
        if ((req as { method: string }).method === "PUT") return { status: 200, json: { rev: 1 }, text: '{"rev":1}' };
      }
      return serve(req);
    };
    const pass = plugin.syncNow();
    await until(() => Modal.shown.length === 1, "download question");
    await confirm(Modal.shown[0], "Download the vault");
    await until(() => Modal.shown.length > 1 || requestUrlMock.calls.some(r =>
      (r as { url: string }).url.endsWith("/api/head")), "second question or first pass");
    expect(Modal.shown).toHaveLength(2);
    expect(bodyOf(Modal.shown[1]).log.headings).toContain("Back up this vault before the first sync");
    Modal.shown[1].close();
    await pass;
    expect(plugin.settings.firstSyncAcknowledged).toBe(false);
  });

  it("describes the download scope after its destination", async () => {
    const plugin = await boot({ firstSyncAcknowledged: false, onlyPaths: "notes/**", syncConfigDir: true }, {}, new Map());
    const pass = plugin.syncNow();
    await until(() => Modal.shown.length === 1, "download question");
    const modal = Modal.shown[0];
    const shown = [...bodyOf(modal).log.paragraphs];
    modal.close();
    await pass;
    expect(shown.slice(1, 3)).toEqual([
      `This first sync is with the server at ${FIRST}.`,
      "Only these paths sync: notes/**. Of the Obsidian configuration folder, only what these paths allow syncs.",
    ]);
  });

  it("reports and rolls back an unsaved first key", async () => {
    const plugin = await boot({ encryptionMode: "plaintext", masterKey: "", vaultSalt: "" });
    plugin.saveData = async () => { throw new Error("disk full"); };
    plugin.requestEncryptionTarget("encrypted", KEY, SALT, { minted: true });
    await until(() => Notice.shown.length > 0 || plugin.settings.masterKey !== "", "first key attempt");
    await flush();
    expect(Notice.shown).toContain("The new key could not be saved, so encryption was not turned on: disk full");
    expect(plugin.settings).toMatchObject({ encryptionMode: "plaintext", masterKey: "", vaultSalt: "" });
  });
});

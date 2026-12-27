// The plugin's settings tab, with the constants and helpers only it uses.
// Imports `main.ts` for types only, so the plugin can import this file without a cycle.

import { App, Notice, Platform, PluginSettingTab, Setting, type Vault } from "obsidian";
import {
  joinPayload,
  probeRemote,
  probeSummary,
  proveMasterKey,
  type RemoteProbe,
} from "./onboarding";
import { generateMasterKey, generateVaultSalt } from "./crypto";
import { allHotkeys, assignHotkey, boundHotkeys, openHotkeySettings } from "./hotkey-bridge";
import {
  SUGGESTED_SYNC_HOTKEY,
  findBindingConflicts,
  formatBindings,
  formatHotkey,
} from "./hotkeys";
import type { ConflictMode, FirstSyncNotes } from "./merge";
import { LOG_ENTRIES_RANGE } from "./log";
import { shortSnapshot, type NoticeLevel } from "./notify";
import { countInScope, parseGlobs } from "./paths";
import { MAX_LANES, clampLanes } from "./pool";
import { normalizeServerUrl, type SetupPayload } from "./setup-link";
import type { SyncMode } from "./sync-policy";
import {
  ConnectionHold,
  endpointIdentity,
  dataResponsibility,
  isUnconfigured,
  configDirOf,
  MAX_RETRY_ATTEMPTS,
  RESUME_AUTOMATIC_LABEL,
  LARGE_MD_BUTTON,
  message,
  markDestructive,
} from "./ui-common";
import {
  ConfirmModal,
  PassphraseKeyModal,
  DeviceSetupModal,
  PasteSetupModal,
} from "./modals";
import type LogSyncPlugin from "./main";

/** The manual-join form's unsaved fields. Drafts, deliberately: nothing here is settings. */
export interface JoinDraft {
  url: string;
  token: string;
  name: string;
  key: string;
}

export function emptyJoinDraft(): JoinDraft {
  return { url: "", token: "", name: "", key: "" };
}

/** Where a user with no clone can read the setup instructions the first-run panel names. */
const REPO_URL = "https://github.com/pc418/cloudflare-r2do-sync#readme";

export const RESUME_AUTOMATIC_DESC =
  "Several syncs in a row did not finish, so automatic sync is waiting before it tries again. " +
  "Resume lets startup, timer and file-change sync run now.";

export const RESUME_AFTER_LOG_FAILURE_DESC =
  "Automatic sync stopped because the recovery record could not be read or written. " +
  "Resume retries it; an unreadable record is saved beside it before automatic sync resumes.";

/** Under "Access token" while the token of the previous address is parked. */
const TOKEN_PARKED_DESC =
  "The server address changed, so this device sends nothing until you enter the token for the " +
  "new address. Put the old address back and its token returns.";

export class LogSyncSettingTab extends PluginSettingTab {
  /**
   * The manual-join form's state, held on the tab because `display()` destroys the controls.
   * None of it is settings: a half-filled form must not produce a half-configured device.
   */
  #joinDraft: JoinDraft = emptyJoinDraft();
  #draftOwner: number | undefined;
  readonly #draftTokens = new Map<string, string>();
  #probe: RemoteProbe | null = null;
  #probeError: string | null = null;
  /**
   * Bumped whenever the credentials change or a new probe starts. A reply carrying a stale
   * generation is dropped: the network does not care that the user has retyped the URL, and
   * an answer about the previous vault must never become this form's state.
   */
  #probeGeneration = 0;

  /**
   * Fields that stage their value until they lose focus, so the page can flush them if it
   * closes first. Rebuilt by every `display()`, because the controls are.
   */
  #pending: Array<() => void> = [];

  /** For each field that waits for its blur, whether it holds something not taken yet. */
  #edited: Array<() => boolean> = [];

  /**
   * The connection this drawing of the page belongs to. Null while no drawing is complete and
   * on screen, which is when nothing may redraw it.
   */
  #held: ConnectionHold | null = null;

  /**
   * Why the mobile status-bar override could not be installed, or `null`. Kept across a
   * `display()` because the redraw that shows it is the one the failure triggered.
   */
  mobileStatusBarError: string | null = null;

  constructor(
    app: App,
    private readonly plugin: LogSyncPlugin
  ) {
    super(app, plugin);
  }

  /** Bind actions when the control is drawn, not when the callback fires. */
  #guard<Args extends unknown[]>(action: (...args: Args) => void | Promise<void>) {
    const held = this.#drawing();
    return (...args: Args) => {
      if (this.#current(held)) return action(...args);
    };
  }

  /**
   * Adds a show/hide toggle beside a masked field. Secrets stay hidden by default so they do
   * not end up in a screen share, but they have to be readable to be copied to a new device.
   */
  #addReveal(setting: Setting, input: HTMLInputElement): void {
    setting.addExtraButton((b) =>
      b
        .setIcon("eye")
        .setTooltip("Show or hide")
        .onClick(this.#guard(() => {
          const hidden = input.type === "password";
          input.type = hidden ? "text" : "password";
          b.setIcon(hidden ? "eye-off" : "eye");
        }))
    );
  }

  /** Section title. `setHeading()` rather than a hand-rolled `<h3>`, which no theme styles. */
  #heading(containerEl: HTMLElement, text: string): void {
    new Setting(containerEl).setName(text).setHeading();
  }

  /**
   * Whether the page still shows this device's connection. If not, the user is told, nothing
   * is done, and the page is drawn again so that the next edit starts from what is true.
   */
  #current(held: ConnectionHold): boolean {
    if (held.check()) return true;
    if (held === this.#held) this.display();
    return false;
  }

  /**
   * The plugin has taken over a connection. A page that shows the previous one is drawn again,
   * unless a field holds an edit: that one is refused, with the reason, when it is committed.
   */
  connectionSettled(): void {
    if (this.#held?.stale === true && !this.#edited.some((edited) => edited())) this.display();
  }

  /**
   * Takes a field's value when it loses focus, if it was edited and the page is still about
   * the same connection. Returns the same step for the other moments that commit a field.
   */
  #onBlur(input: HTMLElement, edited: () => boolean, commit: () => void | Promise<void>): () => void {
    const held = this.#drawing();
    const run = (): void => {
      if (edited() && this.#current(held)) void commit();
    };
    input.addEventListener("blur", run);
    this.#edited.push(edited);
    return run;
  }

  /** The hold of the drawing in progress. */
  #drawing(): ConnectionHold {
    if (this.#held === null) throw new Error("the settings page is not being drawn");
    return this.#held;
  }

  /**
   * Commits a staged field on blur, on Enter, and once more if the page closes while it is
   * still focused.
   *
   * Saving per keystroke stores every prefix of what is being typed: each one rebuilds the
   * engine, and for a value with a guard behind it — `protectPercent` — typing "100" over a
   * 50 stores 1, then 10, and raises the "turn the guard off?" modal in the middle of the
   * word. An unedited field commits nothing, so blur followed by the close-flush costs nothing.
   */
  #stage(
    input: HTMLElement,
    edited: () => boolean,
    commit: () => void | Promise<void>,
    commitOnEnter = true
  ): void {
    const run = this.#onBlur(input, edited, commit);
    if (commitOnEnter) {
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") run();
      });
    }
    this.#pending.push(run);
  }

  /** Obsidian closes the tab without blurring the focused field. Do not lose what it holds. */
  hide(): void {
    const pending = this.#pending;
    this.#pending = [];
    this.#edited = [];
    this.#held = null;
    for (const flush of pending) flush();
  }

  /**
   * A numeric setting that stores what it can use, and says so when it cannot.
   *
   * Out-of-range input is refused rather than rounded: the stored value only ever changes to
   * something inside the documented range. Refusals are announced — the field silently
   * disagreeing with what is stored looks exactly like a value that was accepted.
   */
  #number(
    containerEl: HTMLElement,
    opts: {
      name: string;
      desc: string;
      value: number;
      /** Accepted range in words, used verbatim when a value is refused. */
      range: string;
      accept: (n: number) => boolean;
      apply: (n: number) => void;
      /** A second look before a value that switches a protection off. False keeps the old one. */
      confirm?: (n: number) => Promise<boolean>;
    }
  ): void {
    new Setting(containerEl)
      .setName(opts.name)
      .setDesc(opts.desc)
      .addText((t) => {
        let stored = opts.value;
        t.setValue(String(stored));
        const entered = (): string => t.inputEl.value.trim();
        this.#stage(t.inputEl, () => entered() !== String(stored), async () => {
          const raw = entered();
          const n = Number(raw);
          if (raw === "" || !Number.isInteger(n) || !opts.accept(n)) {
            t.setValue(String(stored));
            new Notice(`${opts.name} takes ${opts.range}. Keeping ${stored}.`, 8000);
            return;
          }
          if (opts.confirm !== undefined) {
            const held = new ConnectionHold(this.plugin);
            if (!(await opts.confirm(n)) || !held.check()) {
              t.setValue(String(stored));
              this.connectionSettled();
              return;
            }
          }
          opts.apply(n);
          stored = n;
          t.setValue(String(stored));
          await this.plugin.saveSettings();
        });
      });
  }

  /**
   * "Sync hotkey" — read the binding, and offer one when that is safe.
   *
   * The plugin claims no key of its own: Obsidian's API docs advise plugins against default
   * hotkeys because they collide with the user's and with other plugins. So the one-click offer
   * appears only on an explicit click, and only when the suggested keystroke is *provably* free.
   * Every read can come back "cannot tell" (the hotkey manager is undocumented internals), and
   * then the row says where to go instead of guessing at a binding.
   */
  #hotkeyRow(containerEl: HTMLElement): void {
    const isMac = Platform.isMacOS === true;
    const commandId = this.plugin.syncCommandId;
    const query = this.plugin.hotkeySearchQuery;
    const manually = `Open Settings → Hotkeys and search "${query}".`;
    const bound = boundHotkeys(this.app, commandId);
    const bindings = allHotkeys(this.app);
    const suggestion = formatHotkey(SUGGESTED_SYNC_HOTKEY, isMac);
    const taken =
      bindings === null
        ? null
        : findBindingConflicts(bindings, SUGGESTED_SYNC_HOTKEY, [commandId], isMac);

    const state =
      bound === null
        ? `This device's bindings could not be read. ${manually}`
        : bound.length > 0
          ? `Currently ${formatBindings(bound, isMac)}, which runs the same pass as the ribbon icon.`
          : 'Not set. "Sync now" runs the same pass as the ribbon icon, and every other action ' +
            "on this page can take a key of its own in Settings → Hotkeys.";
    const clash =
      taken !== null && taken.length > 0
        ? ` ${suggestion} is already used by ${taken.length} other command${taken.length === 1 ? "" : "s"}, so pick your own.`
        : "";

    const row = new Setting(containerEl).setName("Sync hotkey").setDesc(state + clash);

    const free = bound !== null && bound.length === 0 && taken !== null && taken.length === 0;
    if (free) {
      row.addButton((b) =>
        b
          .setButtonText(`Use ${suggestion}`)
          .setCta()
          .onClick(this.#guard(() => {
            if (!assignHotkey(this.app, commandId, SUGGESTED_SYNC_HOTKEY)) {
              new Notice(`R2DO Sync could not set the hotkey. ${manually}`, 10_000);
              return;
            }
            new Notice(`R2DO Sync: ${suggestion} now starts a sync.`);
            this.display();
          }))
      );
    }

    row.addButton((b) =>
      b
        .setButtonText(bound !== null && bound.length > 0 ? "Change" : "Choose")
        .onClick(this.#guard(() => {
          if (!openHotkeySettings(this.app, query)) new Notice(manually, 10_000);
        }))
    );
  }

  /**
   * What a fresh install sees instead of two unexplained credential fields.
   *
   * The two ways in are not interchangeable and the difference is invisible from the fields
   * alone: only a setup link or QR carries the vault's master key, so a second device that is
   * configured by hand mints a key of its own and is refused at the first pass. That used to
   * be discoverable only by hitting it, since the cure lived in a banner that appears *after*
   * the failure. Leading with both routes puts the choice before the mistake.
   */
  /**
   * The whole setup form: the link route, and every field a manual join needs — master key
   * included.
   *
   * It used to be prose plus a "Paste setup link" button, with the fields scattered across
   * Connection and Encryption and **no way to enter an existing master key**. A hand-configured
   * device therefore minted a key of its own and only found out at the first pass. Worse,
   * committing URL and token alone flipped `isUnconfigured` and revealed the rest of the page
   * with that minted key already in place.
   *
   * So nothing here writes settings. The fields are drafts; the probe asks the server what the
   * vault actually is; and only a completed join persists anything, through `applySetup` —
   * the same path a setup link takes.
   */
  #renderFirstRun(containerEl: HTMLElement): void {
    this.#heading(containerEl, "Set up sync");
    containerEl.createEl("p", {
      text:
        "This device is not connected to a vault yet. Paste a setup link if another device " +
        "already syncs this vault — it carries the master key, which nothing else does. " +
        "Otherwise fill in the fields below and this page will ask the server what it holds.",
    });

    new Setting(containerEl)
      .setName("Join a vault that already syncs")
      .setDesc("The setup link or QR from a configured device. It carries the master key.")
      .addButton((b) =>
        b
          .setButtonText("Paste setup link")
          .setCta()
          .onClick(this.#guard(() => new PasteSetupModal(this.app, this.plugin).open()))
      );

    const join = containerEl.createEl("p");
    join.appendText("On the device that already syncs, open ");
    join.createEl("strong", { text: "Settings → R2DO Sync → Set up another device" });
    join.appendText(
      ". Scan the QR with this device\u2019s camera, or press \"Show setup link\" there, copy it, " +
        "and paste it with the button above — that is the route for a second computer, which " +
        "has nothing to scan with."
    );

    this.#heading(containerEl, "Or set it up by hand");

    const first = containerEl.createEl("p");
    first.appendText("Setting up the first device? Run ");
    first.createEl("strong", { text: "scripts/setup.mjs" });
    first.appendText(" from the ");
    first.createEl("a", { text: "project repository", href: REPO_URL });
    first.appendText(" on a computer and paste what it prints below.");

    if (this.#draftOwner !== this.plugin.vaultIdentity) {
      this.#joinDraft = emptyJoinDraft();
      this.#draftTokens.clear();
      this.#resetProbe();
      this.#draftOwner = this.plugin.vaultIdentity;
    }
    const draft = this.#joinDraft;
    const held = this.#drawing();
    let showToken: (value: string) => void;

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Base URL of the sync Worker — not the agent Worker, if you run one.")
      .addText((t) => {
        t.setValue(draft.url);
        t.onChange(this.#guard((v) => {
          if (endpointIdentity(v) !== endpointIdentity(draft.url)) {
            draft.token = this.#draftTokens.get(endpointIdentity(v)) ?? "";
            showToken(draft.token);
          }
          draft.url = v;
          this.#resetProbe();
        }));
      });

    const tokenSetting = new Setting(containerEl)
      .setName("Access token")
      .setDesc("Printed by scripts/setup.mjs. Never the admin token.");
    tokenSetting.addText((t) => {
      t.inputEl.type = "password";
      showToken = value => { t.setValue(value); };
      showToken(draft.token);
      this.#addReveal(tokenSetting, t.inputEl);
      t.onChange(this.#guard((v) => {
        draft.token = v;
        this.#draftTokens.set(endpointIdentity(draft.url), v);
        this.#resetProbe();
      }));
    });

    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Recorded on every snapshot this device commits.")
      .addText((t) => {
        t.setPlaceholder(this.plugin.settings.deviceName || "this device");
        t.setValue(draft.name);
        t.onChange(this.#guard((v) => {
          draft.name = v;
          this.#probeGeneration++;
        }));
      });

    // The probe is a required step, not a diagnostic: it is what decides whether a master key
    // is even asked for, and it reads nothing this URL and token cannot already read.
    new Setting(containerEl)
      .setName("Check the vault")
      .setDesc("Asks the server whether this vault is new, encrypted, or plaintext.")
      .addButton((b) => {
        b.setButtonText(this.#probe === null ? "Check" : "Check again").onClick(this.#guard(() => {
          void this.#runProbe();
        }));
      });

    const probe = this.#probe;
    if (this.#probeError !== null) {
      containerEl.createEl("p", { text: this.#probeError, cls: "r2do-error" });
    } else if (probe !== null) {
      containerEl.createEl("p", { text: probeSummary(probe) });
    }

    if (probe !== null && probe.kind === "encrypted") {
      const keySetting = new Setting(containerEl)
        .setName("Master key")
        .setDesc("Base64, 32 bytes — the key saved when this vault was created.");
      keySetting.addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("Base64, 32 bytes");
        t.setValue(draft.key);
        this.#addReveal(keySetting, t.inputEl);
        t.onChange(this.#guard((v) => {
          draft.key = v;
          this.#probeGeneration++;
        }));
      });
    }

    if (probe !== null) {
      new Setting(containerEl).addButton((b) => {
        b.setButtonText(probe.kind === "empty" ? "Create this vault" : "Join this vault")
          .setCta()
          .onClick(this.#guard(() => {
            void this.#completeJoin(held);
          }));
      });
    }

    // Always shown, not only after a probe: it is the thing worth reading before typing a
    // token, and it names the probed mode once the server has settled what this vault is.
    containerEl.createEl("p", {
      text: dataResponsibility(
        probe === null
          ? this.plugin.settings.encryptionMode
          : probe.kind === "plaintext"
            ? "plaintext"
            : "encrypted"
      ),
      cls: "r2do-disclaimer",
    });
  }

  /**
   * A changed credential invalidates what the server said about the old one.
   *
   * It deliberately does not re-render: `onChange` fires per keystroke, and rebuilding the
   * page there would destroy the field being typed into. The generation bump is what makes
   * that safe — an in-flight reply is dropped, and `#completeJoin` refuses a probe whose
   * credentials no longer match the fields.
   */
  #resetProbe(): void {
    this.#probeGeneration += 1;
    this.#probe = null;
    this.#probeError = null;
  }

  /**
   * Asks the server what this vault is. Writes nothing: a failure here is exactly the case
   * that used to be accepted silently and discovered a day later.
   */
  async #runProbe(): Promise<void> {
    const draft = this.#joinDraft;
    let url: string;
    try {
      url = normalizeServerUrl(draft.url.trim());
    } catch (e) {
      this.#probe = null;
      this.#probeError = `That server URL is not usable: ${message(e)}`;
      this.display();
      return;
    }
    if (draft.token.trim() === "") {
      this.#probe = null;
      this.#probeError = "An access token is needed to read the vault.";
      this.display();
      return;
    }
    const token = draft.token.trim();
    const generation = ++this.#probeGeneration;
    const held = this.#drawing();
    const current = () => generation === this.#probeGeneration && !held.stale;
    try {
      const probe = await probeRemote(this.plugin.apiFor(url, token, current), { url, token });
      // Dropped, not applied: while this was in flight the user may have retyped the URL, and
      // an "empty vault" answer about the old one would otherwise offer to mint a key here.
      if (!current()) return;
      this.#probe = probe;
      this.#probeError = null;
    } catch (e) {
      if (!current()) return;
      this.#probe = null;
      // Named rather than generic: the live failure this form was built for was a URL pointing
      // at the wrong Worker, which answers, just not to these routes.
      this.#probeError =
        `Could not read that vault: ${message(e)}. Check the URL points at the sync Worker ` +
        "and the token is current. Nothing has been saved.";
    }
    this.display();
  }

  /**
   * Proves the key, then hands the whole join to `applySetup`.
   *
   * Order is the guarantee: every refusal below happens before a single setting is written,
   * and no key is minted on any path that does not reach the end.
   */
  async #completeJoin(held: ConnectionHold): Promise<void> {
    const probe = this.#probe;
    if (probe === null) return;
    const generation = ++this.#probeGeneration;
    const draft = this.#joinDraft;

    // The join uses the credentials the server actually answered about, never whatever is in
    // the fields now. If they have diverged, refuse: authorising a vault nobody probed is how
    // "empty, mint a key" gets applied to somebody's existing snapshots.
    let typedUrl: string;
    try {
      typedUrl = normalizeServerUrl(draft.url.trim());
    } catch {
      typedUrl = "";
    }
    if (typedUrl !== probe.url || draft.token.trim() !== probe.token) {
      this.#resetProbe();
      this.#probeError =
        "The server URL or access token changed after the vault was checked. Press Check " +
        "again so this device knows what it is joining. Nothing has been saved.";
      this.display();
      return;
    }

    const name = draft.name.trim() || this.plugin.settings.deviceName || "this device";

    // Everything that can refuse happens here, before a single setting is written.
    let payload: SetupPayload;
    let minted: boolean;
    let enteredKey: string;
    try {
      // Captured once, before the await. `proveMasterKey` decrypts, and the field stays
      // editable while it does — re-reading `draft.key` afterwards would persist a value that
      // never opened the manifest, which is the exact failure the proof exists to prevent.
      enteredKey = draft.key.trim();
      if (probe.kind === "encrypted") {
        if (probe.manifest === null) throw new Error("no snapshot to check the key against");
        await proveMasterKey(probe.manifest, enteredKey);
      }
      // The mint for an empty vault happens here, after the server said the vault is empty —
      // a choice made on a screen that said so, never a silent side effect of typing a URL.
      minted = probe.kind === "empty";
      payload = joinPayload({
        url: probe.url,
        token: probe.token,
        name,
        kind: probe.kind,
        key: minted ? generateMasterKey() : enteredKey,
        publishedSalt: probe.vaultSalt,
        provisionalSalt: this.plugin.settings.vaultSalt || generateVaultSalt(),
      });
    } catch (e) {
      if (!this.#current(held) || generation !== this.#probeGeneration) return;
      this.#probeError = `${message(e)} Nothing has been saved.`;
      this.display();
      return;
    }
    // Proving the key took a while, and a setup link may have connected the device meanwhile.
    if (!this.#current(held) || generation !== this.#probeGeneration) return;

    try {
      // A minted key exists nowhere else yet, so it must pass the one-time backup gate before
      // anything is uploaded. A key the user typed is already in their backup.
      await this.plugin.applySetup(payload, { backedUp: !minted });
      this.#joinDraft = emptyJoinDraft();
      this.#draftTokens.clear();
      this.#resetProbe();
      this.display();
    } catch (e) {
      // `applySetup` rolls its own mutation back — settings *and* the in-memory state it
      // resets, which this page cannot reach — so the claim below is one it can keep.
      this.#probeError = `Setting this device up failed: ${message(e)} This device was left as it was.`;
      this.display();
    }
  }

  /**
   * How this plugin behaves, at the top where it is read.
   *
   * This used to be the last paragraph on the page, below "Advanced" — the best orientation
   * text here, placed where someone deciding whether to trust the thing would never reach it.
   */
  #renderOverview(containerEl: HTMLElement): void {
    containerEl.createEl("p", {
      text:
        "Two-way sync: changes from other devices are pulled and merged into this vault " +
        "before anything is uploaded. Notes that both devices edited in the same place are " +
        "never merged blindly — the other version is saved as a .conflict-… copy beside " +
        "yours. Sync halts only if the remote is unreadable with this device's master key, " +
        "and pauses to ask if a pull would destroy a large share of this vault. Every " +
        "snapshot stays restorable from Snapshot history until the server's retention " +
        "policy trims it.",
    });
  }

  /** Redraw synchronously so no other staged control inherits the new identity. */
  async #commitCredential(held: ConnectionHold, apply: () => void): Promise<void> {
    apply();
    const saving = this.plugin.saveSettings();
    if (held === this.#held && held.stale) this.display();
    await saving;
  }

  #renderConnection(containerEl: HTMLElement): void {
    this.#heading(containerEl, "Connection");
    const held = this.#drawing();

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Base URL of the sync Worker, e.g. https://obsidian-log-sync.<sub>.workers.dev")
      .addText((t) => {
        let stored = this.plugin.settings.serverUrl;
        t.setValue(stored);
        this.#stage(t.inputEl, () => t.inputEl.value.trim() !== stored, async () => {
          const entered = t.inputEl.value.trim();
          let next: string;
          try {
            next = entered === "" ? "" : normalizeServerUrl(entered);
          } catch (e) {
            t.setValue(stored);
            new Notice(`R2DO Sync server URL rejected: ${message(e)}`, 10_000);
            return;
          }
          stored = next;
          t.setValue(next);
          await this.#commitCredential(held, () => {
            this.plugin.settings.serverUrl = next;
          });
        });
      });

    // Declare first, then add controls. A component callback runs synchronously inside
    // addText(), so chaining it onto the declaration reads the const before it is bound —
    // a TDZ ReferenceError that aborted display() and hid every setting below this one.
    const tokenSetting = new Setting(containerEl)
      .setName("Access token")
      .setDesc(
        this.plugin.hasSuspendedToken
          ? TOKEN_PARKED_DESC
          : "Printed by scripts/setup.mjs. One token authenticates this vault and every device " +
              "can share it; re-issue or revoke it with scripts/access-token.mjs. Never the admin token."
      );
    tokenSetting.addText((t) => {
      t.inputEl.type = "password";
      let stored = this.plugin.settings.accessToken;
      t.setValue(stored);
      this.#addReveal(tokenSetting, t.inputEl);
      this.#stage(t.inputEl, () => t.inputEl.value.trim() !== stored, async () => {
        const entered = t.inputEl.value.trim();
        stored = entered;
        t.setValue(entered);
        await this.#commitCredential(held, () => {
          this.plugin.settings.accessToken = entered;
        });
      });
    });

    // Beside the two fields it tests. It was at the bottom of "Advanced", a page away from
    // the only two values it can tell you anything about, and it is a first-run tool.
    new Setting(containerEl)
      .setName("Test connection")
      .setDesc("Checks the URL and token against the server.")
      .addButton((b) =>
        b.setButtonText("Test").onClick(this.#guard(async () => {
          try {
            const api = this.plugin.apiFor(
              this.plugin.settings.serverUrl,
              this.plugin.settings.accessToken
            );
            const head = await api.getHead();
            if (!this.#current(held)) return;
            const shown =
              head === null
                ? "(empty vault)"
                : shortSnapshot(head);
            new Notice(`R2DO Sync OK. Remote head: ${shown}`);
          } catch (e) {
            if (!this.#current(held)) return;
            new Notice(`R2DO Sync failed: ${message(e)}`, 10_000);
          }
        }))
      );
  }

  #deviceNameRow(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Recorded in each commit so you can tell devices apart in history.")
      .addText((t) => {
        let stored = this.plugin.settings.deviceName;
        t.setValue(stored);
        const entered = (): string => t.inputEl.value.trim() || "device";
        this.#stage(t.inputEl, () => entered() !== stored, async () => {
          const next = entered();
          stored = next;
          t.setValue(next);
          this.plugin.settings.deviceName = next;
          await this.plugin.saveSettings();
        });
      });
  }

  #renderThisDevice(containerEl: HTMLElement): void {
    this.#heading(containerEl, "This device");
    this.#deviceNameRow(containerEl);

    const hasKey = this.plugin.settings.masterKey.trim() !== "";
    const blockedReason = isUnconfigured(this.plugin.settings)
      ? "Set the server URL and access token first — there is nothing to hand over yet."
      : this.plugin.encryptionEnabled && !hasKey
        ? "Waiting for this device's master key to be generated."
        : this.plugin.encryptionEnabled && !this.plugin.settings.masterKeyBackedUp
          ? "Back up the vault master key first. Sending it to another device is not a backup."
          : null;
    new Setting(containerEl)
      .setName("Set up another device")
      .setDesc(
        blockedReason ??
          `Hands the server URL${this.plugin.encryptionEnabled ? ", an access token and the master key" : " and an access token"} to a new device — as a ` +
            "QR code to scan from a phone, or as a link to paste into one that cannot scan."
      )
      .addButton((b) =>
        b
          .setButtonText("Set up device")
          // Offering a window whose every button can only refuse is a dead end dressed as
          // an action. The reason belongs in the description, not in a notice after a click.
          .setDisabled(blockedReason !== null)
          .onClick(this.#guard(() => new DeviceSetupModal(this.app, this.plugin).open()))
      );

    new Setting(containerEl)
      .setName("Apply a setup link")
      .setDesc(
        "Paste a setup link copied from another device. Use this when scanning the QR opens " +
          "a browser instead of Obsidian — common on phones."
      )
      .addButton((b) =>
        b.setButtonText("Paste link").onClick(this.#guard(() => new PasteSetupModal(this.app, this.plugin).open()))
      );

    // Here rather than in a catch-all section: it is this device's relationship with the
    // others, which is what the rest of this section is about.
    new Setting(containerEl)
      .setName("Sync settings between devices")
      .setDesc(
        "Shares the vault-wide settings — sync direction, conflict handling, paths, file size " +
          "limit, safety threshold, sync timing, log/history/retry knobs, report folder — through " +
          "the server, encrypted when your notes are. The most recent change on any device wins. " +
          "Always per-device: credentials, device name, notices, and parallel lanes."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.syncSettings).onChange(this.#guard(async (v) => {
          this.plugin.settings.syncSettings = v;
          await this.plugin.saveSettings();
        }))
      );
  }

  #renderEncryption(containerEl: HTMLElement): void {
    this.#heading(containerEl, "Encryption");
    containerEl.createEl("p", {
      text:
        "Encryption is the default. File contents and paths are encrypted before upload, " +
        "and sync cannot start until the key backup is acknowledged. Random keys are " +
        "recommended; a passphrase-derived key is available when memory recovery matters.",
    });

    // Callers check their own hold first; the one here covers the questions asked below.
    const requestEncryptedTarget = (key: string, vaultSalt: string, minted = false) => {
      const held = new ConnectionHold(this.plugin);
      const run = () => {
        if (!held.check()) return;
        this.plugin.requestEncryptionTarget("encrypted", key, vaultSalt, { minted });
      };
      const changesActive =
        this.plugin.hasSyncedSnapshot &&
        (!this.plugin.encryptionEnabled || key.trim() !== this.plugin.settings.masterKey.trim());
      if (!changesActive) {
        // Nothing is synced yet, so no snapshot has to be migrated — but this device may
        // already hold the vault's key, typed in from another device and not yet used. A new
        // one would replace it silently, and the vault it opens would then be unreachable
        // from here. Creating the FIRST key is not a replacement and is not interrupted: that
        // is the onboarding path, and a confirmation there is noise.
        const replacing = this.plugin.settings.masterKey.trim();
        if (replacing !== "" && replacing !== key.trim()) {
          new ConfirmModal(this.app, {
            title: "Replace the key this device holds?",
            body: [
              "This device already has a vault master key. Replacing it with a new one points " +
                "this device at a different vault, and anything encrypted under the old key " +
                "stays readable only to whoever still has it.",
              "If you have not saved the current key anywhere, copy it out first — this is the " +
                "last moment it exists on this device.",
            ],
            confirmText: "Replace the key",
            cancelText: "Keep the current key",
            onConfirm: run,
          }).open();
          return;
        }
        run();
        return;
      }
      new ConfirmModal(this.app, {
        title: this.plugin.encryptionEnabled ? "Replace the vault master key?" : "Encrypt this vault now?",
        body:
          "Every file in the current remote snapshot will be authenticated, transformed, " +
          "and uploaded under the new key in one explicit migration. Other devices halt " +
          "until they receive the same key. Local files are not rewritten. Older snapshots stay " +
          (this.plugin.encryptionEnabled
            ? "under the old key: keep it, because this device can no longer open them afterwards."
            : "unencrypted on the server, and this device can no longer open them afterwards."),
        phrase: "REKEY",
        onConfirm: run,
      }).open();
    };

    // `masterKey` is empty until the engine generates one, which is a state with its own
    // description: the old text told a brand-new device that sync was blocked on backing up
    // a key that did not exist yet, beside an empty field.
    const hasKey = this.plugin.settings.masterKey.trim() !== "";
    const keyDesc = !this.plugin.encryptionEnabled
      ? "Plaintext was explicitly selected. Paste a key here to encrypt the vault."
      : !hasKey
        ? "A random key is generated for this vault as soon as the server URL and access " +
          "token are in place, and shown for you to save before anything is uploaded."
        : this.plugin.settings.masterKeyBackedUp
          ? "Encryption is ON and the backup gate is complete. Paste only to stage an explicit re-key."
          : "Encryption is ON but sync is blocked until you back up and acknowledge this key.";

    // Same two-step shape as the access-token field, for the same TDZ reason.
    const keySetting = new Setting(containerEl).setName("Vault master key").setDesc(keyDesc);
    keySetting
      .addText((t) => {
        const previous = this.plugin.settings.masterKey;
        t.inputEl.type = "password";
        t.setPlaceholder("Base64, 32 bytes");
        t.setValue(previous);
        this.#addReveal(keySetting, t.inputEl);

        // Stage on blur, never per keystroke. The active key is not mutated until the
        // backup gate and (for an established vault) explicit CAS migration both succeed.
        this.#onBlur(t.inputEl, () => t.inputEl.value.trim() !== previous, () => {
          const next = t.inputEl.value.trim();
          if (next === "") {
            t.setValue(previous);
            new Notice('Use "Turn off encryption" so plaintext mode cannot be selected accidentally.', 10_000);
            return;
          }
          const salt = this.plugin.settings.vaultSalt || generateVaultSalt();
          requestEncryptedTarget(next, salt);
          t.setValue(previous);
        });
      })
      .addButton((b) =>
        markDestructive(b.setButtonText("Generate")).onClick(this.#guard(() => {
          // The one call site that creates a key from nothing, and so the only one entitled to
          // the persist-then-prompt order.
          requestEncryptedTarget(
            generateMasterKey(),
            this.plugin.settings.vaultSalt || generateVaultSalt(),
            true
          );
        }))
      )
      .addButton((b) =>
        b.setButtonText("Set from passphrase").onClick(this.#guard(() => {
          const held = new ConnectionHold(this.plugin);
          new PassphraseKeyModal(this.app, {
            initialSalt: this.plugin.settings.vaultSalt || generateVaultSalt(),
            onDerived: (key, vaultSalt) => {
              if (held.check()) requestEncryptedTarget(key, vaultSalt);
            },
          }).open();
        }))
      );

    if (this.plugin.encryptionEnabled && hasKey && !this.plugin.settings.masterKeyBackedUp) {
      new Setting(containerEl)
        .setName("Key backup required")
        .setDesc("Sync is disabled until the generated or derived key is saved.")
        .addButton((b) => b.setButtonText("Back up now").setCta().onClick(this.#guard(() => {
          this.plugin.requestEncryptionTarget(
            "encrypted",
            this.plugin.settings.masterKey,
            this.plugin.settings.vaultSalt || generateVaultSalt()
          );
        })));
    }

    // No separate "Reveal master key" row: the field above has the eye toggle, which shows
    // the same key in place, and handing it to another device is "Set up another device".
    // Three ways to look at one secret is two more places for it to end up on a screen.
    if (this.plugin.encryptionEnabled && hasKey) {
      new Setting(containerEl)
        .setName("Turn off encryption")
        .setDesc("Transforms the complete remote snapshot to plaintext. This is not recommended.")
        .addButton((b) =>
          markDestructive(b.setButtonText("Use plaintext")).onClick(this.#guard(() => {
            const held = new ConnectionHold(this.plugin);
            new ConfirmModal(this.app, {
              title: "Turn off encryption?",
              body:
                "Every file path and content blob will become readable to the storage " +
                "provider. The complete remote snapshot must be transformed and re-uploaded. Older " +
                "snapshots stay under the present key: keep it, because this device can no longer " +
                "open them afterwards.",
              phrase: "REKEY",
              onConfirm: () => {
                if (held.check()) this.plugin.requestEncryptionTarget("plaintext", "", "");
              },
            }).open();
          }))
        );
    }
  }

  /**
   * Every file Obsidian has indexed, or null when that cannot be read.
   *
   * The index is the only source cheap enough to consult while someone types: a true scan
   * stats every file in the vault, which is a sync's job. It also holds no hidden files, so
   * the counts built from it say "indexed" rather than "in this vault". A partly-built App
   * has no index at all, and then the page shows no count instead of a wrong one.
   */
  #indexedPaths(): string[] | null {
    const vault: Partial<Vault> | undefined = this.app.vault;
    if (typeof vault?.getFiles !== "function") return null;
    return vault.getFiles().map((file) => file.path);
  }

  #renderScope(containerEl: HTMLElement): void {
    this.#heading(containerEl, "What syncs");

    // Drafts, not settings: the count has to follow what is being typed, while the setting
    // itself is only written on blur — a half-finished glob must never be the live rule.
    // What each draft started from is kept beside it: a rule that arrived from another device
    // while the page was open is not an edit, and closing the page must not undo it.
    let onlyStored = this.plugin.settings.onlyPaths;
    let excludeStored = this.plugin.settings.excludes;
    let onlyDraft = onlyStored;
    let excludeDraft = excludeStored;
    const configDir = configDirOf(this.app);
    const indexed = this.#indexedPaths();
    let onlyHint: HTMLElement | null = null;
    let excludeHint: HTMLElement | null = null;
    const refresh = (): void => {
      if (indexed === null) return;
      const rules = {
        excludes: parseGlobs(excludeDraft),
        onlyPaths: parseGlobs(onlyDraft),
        syncConfigDir: this.plugin.settings.syncConfigDir,
        configDir,
      };
      const kept = countInScope(indexed, rules);
      const unexcluded = countInScope(indexed, { ...rules, excludes: [] });
      const dropped = unexcluded - kept;
      onlyHint?.setText(
        rules.onlyPaths.length === 0
          ? `No allow-list: ${kept} of ${indexed.length} files in Obsidian's index sync. Hidden files are not counted here.`
          : `Allow-list matches ${kept} of ${indexed.length} files in Obsidian's index. Hidden files are not counted here.`
      );
      excludeHint?.setText(
        `Excludes drop ${dropped} file${dropped === 1 ? "" : "s"} of the ${unexcluded} that would otherwise sync.`
      );
    };

    new Setting(containerEl)
      .setName("Only sync matching paths")
      .setDesc("Optional allow-list, one glob per line. Empty means the whole vault. Non-matching remote paths are carried, never deleted.")
      .addTextArea((t) => {
        t.inputEl.addClass("r2do-globs");
        t.setValue(onlyDraft).onChange(this.#guard((v) => {
          onlyDraft = v;
          refresh();
        }));
        this.#stage(
          t.inputEl,
          () => onlyDraft !== onlyStored,
          async () => {
            onlyStored = onlyDraft;
            this.plugin.settings.onlyPaths = onlyDraft;
            await this.plugin.saveSettings();
          },
          false
        );
      });
    if (indexed !== null) onlyHint = containerEl.createDiv({ cls: "r2do-hint" });

    new Setting(containerEl)
      .setName("Exclude globs")
      .setDesc("One per line. Supports * and **.")
      .addTextArea((t) => {
        t.inputEl.addClass("r2do-globs");
        t.setValue(excludeDraft).onChange(this.#guard((v) => {
          excludeDraft = v;
          refresh();
        }));
        this.#stage(
          t.inputEl,
          () => excludeDraft !== excludeStored,
          async () => {
            excludeStored = excludeDraft;
            this.plugin.settings.excludes = excludeDraft;
            await this.plugin.saveSettings();
          },
          false
        );
      });
    if (indexed !== null) excludeHint = containerEl.createDiv({ cls: "r2do-hint" });
    refresh();

    new Setting(containerEl)
      .setName("Sync Obsidian configuration directory")
      .setDesc(`Includes ${configDir}/** except plugins, themes and snippets, this plugin's live/legacy credential directories, and workspace files. Bad config merges can break plugins.`)
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncConfigDir).onChange(this.#guard((enabled) => {
          if (!enabled) {
            this.plugin.settings.syncConfigDir = false;
            void this.plugin.saveSettings();
            return;
          }
          toggle.setValue(false);
          const held = new ConnectionHold(this.plugin);
          new ConfirmModal(this.app, {
            title: "Sync Obsidian configuration files?",
            body:
              "Obsidian's own configuration JSON is not mergeable like notes. A bad " +
              "cross-device overwrite can corrupt settings. Installed plugins, themes and " +
              "CSS snippets are never synced — Obsidian executes those, and syncing them " +
              "would let anyone who can write to this vault run code on your devices. " +
              "R2DO Sync also excludes its own credentials and workspace layouts.",
            phrase: "SYNC CONFIG",
            onConfirm: async () => {
              if (!held.check()) return;
              this.plugin.settings.syncConfigDir = true;
              await this.plugin.saveSettings();
              this.display();
            },
            onCancel: () => {
              toggle.setValue(false);
            },
          }).open();
        }))
      );
  }

  /**
   * How a pass runs and when it starts — direction, timing, and the two knobs that decide how
   * hard it works. They used to sit in an "Advanced" bucket at the far end of the page, which
   * grouped them by how obscure they are rather than by what they do.
   */
  #renderHowItSyncs(containerEl: HTMLElement): void {
    this.#heading(containerEl, "How and when it syncs");

    new Setting(containerEl)
      .setName("Sync direction")
      .setDesc("Two-way merges both sides. Pull-only never commits. Push-only never writes local files and preserves remote conflicts in the snapshot.")
      .addDropdown((d) =>
        d
          .addOption("two-way", "Two-way")
          .addOption("pull-only", "Pull-only")
          .addOption("push-only", "Push-only (backup)")
          .setValue(this.plugin.settings.syncMode)
          .onChange(this.#guard(async (value) => {
            this.plugin.settings.syncMode = value as SyncMode;
            await this.plugin.saveSettings();
          }))
      );

    this.#number(containerEl, {
      name: "Debounce (seconds)",
      desc: "How long edits must settle before a push.",
      value: this.plugin.settings.debounceSeconds,
      range: "0–3600",
      accept: (n) => n >= 0 && n <= 3600,
      apply: (n) => {
        this.plugin.settings.debounceSeconds = n;
      },
    });

    this.#number(containerEl, {
      name: "Periodic sync (minutes)",
      desc: "0 disables. A change takes effect immediately.",
      value: this.plugin.settings.intervalMinutes,
      range: "0–1440",
      accept: (n) => n >= 0 && n <= 1440,
      apply: (n) => {
        this.plugin.settings.intervalMinutes = n;
      },
    });

    new Setting(containerEl)
      .setName("Sync on startup")
      .setDesc(
        "Runs one pass when Obsidian opens this vault, and on mobile again each time you " +
          "return to the app — where a backgrounded app gets no timers, so this is what keeps " +
          "a phone current."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.syncOnStartup).onChange(this.#guard(async (v) => {
          this.plugin.settings.syncOnStartup = v;
          await this.plugin.saveSettings();
        }))
      );

    // Mobile only, because that is the only platform where returning to the app is wired to
    // anything. On desktop the row would be a control for nothing.
    if (Platform.isMobile) {
      this.#number(containerEl, {
        name: "Sync on returning to the app (minutes)",
        desc:
          "How long since the last sync before returning to Obsidian starts one. 0 never " +
          "does. Returning fires more often than it sounds — a screen unlock or a pulled-down " +
          "notification shade counts — so this is what stops that becoming a sync each time. " +
          'Needs "Sync on startup" on.',
        value: this.plugin.settings.resumeSyncMinutes,
        range: "0–1440",
        accept: (n) => n >= 0 && n <= 1440,
        apply: (n) => {
          this.plugin.settings.resumeSyncMinutes = n;
        },
      });
    }

    // A row about keystrokes on a device with no keyboard is noise: mobile Obsidian has no
    // Hotkeys page to send anyone to either.
    if (!Platform.isMobile) this.#hotkeyRow(containerEl);

    this.#number(containerEl, {
      name: "Parallel lanes",
      desc:
        `How many files are read, encrypted, uploaded or downloaded at once (1–${MAX_LANES}). ` +
        "Higher finishes a large vault sooner but uses more memory and can overwhelm a " +
        "phone or a slow link. 1 restores the old one-at-a-time behaviour.",
      value: this.plugin.settings.lanes,
      range: `1–${MAX_LANES}`,
      accept: (n) => n >= 1 && n <= MAX_LANES,
      apply: (n) => {
        this.plugin.settings.lanes = clampLanes(n);
      },
    });

    this.#number(containerEl, {
      name: "Automatic retries",
      desc:
        `Retries after a failed pass before it is left alone (0–${MAX_RETRY_ATTEMPTS}), ` +
        "backing off 1s, 4s, 15s, 1m, 5m. A halted sync is never retried — it needs a person.",
      value: this.plugin.settings.retryAttempts,
      range: `0–${MAX_RETRY_ATTEMPTS}`,
      accept: (n) => n >= 0 && n <= MAX_RETRY_ATTEMPTS,
      apply: (n) => {
        this.plugin.settings.retryAttempts = n;
      },
    });
  }

  /** What happens when two devices changed the same file, and what is still outstanding. */
  #renderConflicts(containerEl: HTMLElement): void {
    this.#heading(containerEl, "Conflicts");

    new Setting(containerEl)
      .setName("Conflict handling")
      .setDesc(
        "What happens when both sides changed a file in ways that cannot be merged. " +
          '"Keep both" parks the losing version beside the winner as a .conflict-… copy. ' +
          "The overwrite modes pick a winner (same result on every device) and DISCARD " +
          "the loser."
      )
      .addDropdown((d) => {
        d.addOption("keep-both", "Keep both (recommended)")
          .addOption("newest", "Newest wins — overwrite")
          .addOption("largest", "Largest wins — overwrite")
          .setValue(this.plugin.settings.conflictMode)
          .onChange(this.#guard(async (v) => {
            const mode = v as ConflictMode;
            const previous = this.plugin.settings.conflictMode;
            if (mode === previous) return;
            if (mode === "keep-both") {
              this.plugin.settings.conflictMode = mode;
              await this.plugin.saveSettings();
              return;
            }
            const held = new ConnectionHold(this.plugin);
            new ConfirmModal(this.app, {
              title: "Let conflicts overwrite?",
              body:
                "The losing version is discarded, not parked. If the remote side loses, " +
                "it stays recoverable from snapshot history — but if THIS device's edit " +
                "loses before it was ever synced, it is gone for good. This applies on " +
                "every device (the setting is shared).",
              onConfirm: async () => {
                if (!held.check()) {
                  d.setValue(previous);
                  return;
                }
                this.plugin.settings.conflictMode = mode;
                await this.plugin.saveSettings();
              },
              onCancel: () => {
                d.setValue(previous);
              },
            }).open();
          }));
      });

    new Setting(containerEl)
      .setName("Notes that differ at a first sync")
      .setDesc(
        "When a device joins this vault and already has another version of a note. " +
          '"Combine" keeps the lines of both in one note. "Treat as a conflict" does not mix ' +
          "them and follows the setting above. It applies on every device (the setting is " +
          "shared), so choose before the new device's first sync."
      )
      .addDropdown((d) => {
        d.addOption("combine", "Combine into one note")
          .addOption("conflict", "Treat as a conflict")
          .setValue(this.plugin.settings.firstSyncNotes)
          .onChange(this.#guard(async (v) => {
            this.plugin.settings.firstSyncNotes = v as FirstSyncNotes;
            await this.plugin.saveSettings();
          }));
      });

    new Setting(containerEl)
      .setName("Unresolved conflicts")
      .setDesc(
        "Files two devices changed in ways that could not be merged. Where both versions are " +
          "on this device, this shows the difference and lets you keep one, keep both, or " +
          "combine them into a single file."
      )
      .addButton((b) =>
        b
          .setButtonText(
            this.plugin.lastConflicts.length > 0
              ? `Review ${this.plugin.lastConflicts.length}`
              : "None"
          )
          .setDisabled(this.plugin.lastConflicts.length === 0)
          .onClick(this.#guard(() => {
            void this.plugin.openConflictReview();
          }))
      );
  }

  /** The guard against a destructive pull, and every way back from one. */
  #renderRecovery(containerEl: HTMLElement): void {
    this.#heading(containerEl, "Safety and recovery");

    // First in the section, because it is the one thing here that is safe to press. Someone
    // who has just lost a note opens this page to find it, and the buttons below are the ones
    // that overwrite vaults — leading with those puts the destructive answers in front of the
    // question most people are actually asking.
    new Setting(containerEl)
      .setName("Snapshot history")
      .setDesc("Browse past snapshots and restore a file or the whole vault.")
      .addButton((b) => b.setButtonText("Browse").onClick(this.#guard(() => void this.plugin.openHistory())));

    this.#number(containerEl, {
      name: "Ask before large changes (%)",
      desc:
        "If a pull would delete or overwrite MORE than this share of the files this device " +
        "syncs, sync pauses and asks which side to keep. At or below it, changes merge " +
        "automatically — anything that cannot be merged is still kept as a .conflict-… " +
        "copy, so nothing is lost by not asking. 100 turns the check off.",
      value: this.plugin.settings.protectPercent,
      range: "whole numbers 0–100",
      accept: (n) => n >= 0 && n <= 100,
      apply: (n) => {
        this.plugin.settings.protectPercent = n;
      },
      // 100 is not a threshold, it is the off switch — worth a second look.
      confirm: (n) =>
        n !== 100
          ? Promise.resolve(true)
          : new Promise<boolean>((resolve) => {
              new ConfirmModal(this.app, {
                title: "Turn off the mass-change guard?",
                body:
                  "At 100 a pull may delete or replace every file on this device without " +
                  "asking. The guard exists for the day a mistaken or malicious remote " +
                  "snapshot arrives; snapshots stay restorable, but only if you notice.",
                confirmText: "Turn it off",
                cancelText: "Keep the guard",
                onConfirm: () => resolve(true),
                onCancel: () => resolve(false),
              }).open();
            }),
    });

    new Setting(containerEl)
      .setName("Preview sync")
      .setDesc("Shows what a sync would change, without changing anything.")
      .addButton((b) => b.setButtonText("Preview").onClick(this.#guard(() => void this.plugin.previewSync())));

    new Setting(containerEl)
      .setName("Pull remote over local")
      .setDesc(
        "Makes this vault match the current remote snapshot: its files are written and " +
          "anything else this device syncs is removed. Changes this device never published " +
          "are kept as .conflict-… copies. Use it when this device is the one that is wrong."
      )
      .addButton((b) =>
        markDestructive(b.setButtonText("Pull remote")).onClick(this.#guard(() => void this.plugin.forcePull()))
      );

    new Setting(containerEl)
      .setName("Push local over remote")
      .setDesc(
        "Publishes this device's files as the new snapshot without merging what other " +
          "devices added since. Local files are not touched, and the snapshot being replaced " +
          "stays in history. Use it when every other copy is the one that is wrong."
      )
      .addButton((b) =>
        markDestructive(b.setButtonText("Push local")).onClick(this.#guard(() => void this.plugin.forcePush()))
      );

    // Last, and warned about hardest: every other action on this page can be undone from
    // Snapshot history, and this is the one that empties it.
    new Setting(containerEl)
      .setName("Rebuild remote history")
      .setDesc(
        "Publishes this device's files as the only snapshot and DISCARDS every earlier one. " +
          "Use it to stop storing something the history still holds, or to start the chain " +
          "over. Nothing it removes can be restored, on any device. The server frees the " +
          "space at a later daily collection, and holds back anything uploaded in the past " +
          "24 hours."
      )
      .addButton((b) =>
        markDestructive(b.setButtonText("Rebuild")).onClick(this.#guard(() => void this.plugin.rebuildHistory()))
      );

    this.#number(containerEl, {
      name: "Rows listed in history",
      desc:
        "How many rows the history browser lists (1–200). Each one is a request. A row is one " +
        "sync, one day or one week, whichever the window is grouped by.",
      value: this.plugin.settings.historyLimit,
      range: "1–200",
      accept: (n) => n >= 1 && n <= 200,
      apply: (n) => {
        this.plugin.settings.historyLimit = n;
      },
    });
  }

  #renderNotices(containerEl: HTMLElement): void {
    this.#heading(containerEl, "Notices");

    // One ordered choice rather than a switch per topic. Independent booleans could express
    // "every pass but never problems" — a stream of "up to date" from a sync that has silently
    // broken — and they left silence as a state the page had to *detect* and warn about
    // instead of something anyone could simply pick.
    new Setting(containerEl)
      .setName("What sync announces")
      .setDesc(
        "Each level also says everything the ones below it would. This is a per-device " +
          "setting: quiet on a phone and loud on a desktop is the ordinary case."
      )
      .addDropdown((d) =>
        d
          .addOption("all", 'All — every pass, "up to date" included')
          .addOption("activity", "Activity — only passes that changed something")
          .addOption("problems", "Problems — conflicts and errors only")
          .addOption("silent", "Silent — nothing")
          .setValue(this.plugin.settings.noticeLevel)
          .onChange(this.#guard(async (v) => {
            this.plugin.settings.noticeLevel = v as NoticeLevel;
            await this.plugin.saveSettings();
            // Redrawn because the warning below belongs to one choice only. Appending it would
            // stack a second copy every time the level changed.
            this.display();
          }))
      );

    if (this.plugin.settings.noticeLevel === "silent") {
      // Silence is a state someone can choose deliberately, so it has to be visible rather
      // than merely reachable: a device that has quietly stopped reporting failures otherwise
      // looks exactly like one that has nothing to report.
      containerEl.createEl("p", {
        cls: "r2do-hint",
        text:
          (Platform.isMobile
            ? "Sync will not say anything at all — failures included. It keeps running and " +
              "keeps recording what it did. Turn on the status bar below, or nothing on " +
              "screen will tell you a sync has started failing."
            : "Sync will not say anything at all — failures included. It keeps running and " +
              "keeps recording what it did: the status bar still shows the state, and the " +
              "sync log still has the detail.") +
          // Silence is the one choice on the page that has to describe itself exactly, and
          // with the switch below on it is silence about the timer only. Leaving the sentence
          // at "nothing at all" would be the page telling the user something untrue about
          // their own settings.
          (this.plugin.settings.alwaysReportManualSync
            ? " This covers sync that runs on its own. A sync you start by hand still reports " +
              "itself, until you turn that off below."
            : ""),
      });
    }

    // The level above governs sync nobody asked for. This governs the answer to a tap, which
    // is the one thing it deliberately never covers — so it sits directly under the level and
    // says so, rather than being discovered later as an exception to it.
    new Setting(containerEl)
      .setName("Always report a sync you start by hand")
      .setDesc(
        'Runs "syncing…" while a sync you started is working and reports what it did when it ' +
          'finishes, whatever the level above says — the ribbon, "Sync now", or a hotkey. Force ' +
          "push, force pull and rebuild history report their result under this too, but they " +
          "announce themselves as they run whatever you set here: those answer a typed " +
          "confirmation, and an answer to a click is never silenced. A timer is untouched — it " +
          "has nobody waiting on it, which is the whole reason the level exists. What the " +
          'summary contains is still yours: turn on "List the changed files" below for names, ' +
          "or leave it off for counts."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.alwaysReportManualSync).onChange(this.#guard(async (v) => {
          this.plugin.settings.alwaysReportManualSync = v;
          await this.plugin.saveSettings();
          // Redrawn because the opener below is the one thing this subsumes: while it is on,
          // that switch has no state it can express. A dead control left on screen is worse
          // than one that steps aside.
          this.display();
        }))
      );

    if (!this.plugin.settings.alwaysReportManualSync) {
      new Setting(containerEl)
        .setName("Say when a sync starts")
        .setDesc(
          'Shows "syncing…" while a sync you started is running, and only then — a timer has ' +
            "nobody to reassure. Kept out of the level above because it answers your tap rather " +
            "than describing the vault, so it still works at Problems and Silent. With the " +
            "switch above off, this is the only reply a manual sync that found nothing gives " +
            "you: leave it on if you sync by hand."
        )
        .addToggle((t) =>
          t.setValue(this.plugin.settings.notifyOnStart).onChange(this.#guard(async (v) => {
            this.plugin.settings.notifyOnStart = v;
            await this.plugin.saveSettings();
          }))
        );
    }

    new Setting(containerEl)
      .setName("List the changed files")
      .setDesc(
        "Names each file that moved, with its line change and the snapshot id, instead of " +
          "counts alone. Long lists are cut off. A line count is net — 5 lines replaced by 5 " +
          "others reads as 0 — and binary files have none. Shapes the pass summary, so it " +
          "needs All or Activity above."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.verboseSyncNotice).onChange(this.#guard(async (v) => {
          this.plugin.settings.verboseSyncNotice = v;
          await this.plugin.saveSettings();
        }))
      );

    new Setting(containerEl)
      .setName("Show the current snapshot")
      .setDesc(
        'Adds a line — "head at kmnpqrs" — to every pass notice, including a pass that changed ' +
          'nothing, which is the point: "up to date" does not say up to date with what. The ' +
          "last 7 characters, the random half of the id; the first ten are a timestamp and " +
          "would look nearly the same on every snapshot. It is the same id the history window " +
          "lists, so you can match one to the other."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.showHeadInNotice).onChange(this.#guard(async (v) => {
          this.plugin.settings.showHeadInNotice = v;
          await this.plugin.saveSettings();
        }))
      );

    // Switch and text in one row, switch first. As two rows the field came before the control
    // deciding whether it mattered, and their pairing had to be explained rather than shown.
    new Setting(containerEl)
      .setName("Label")
      .setDesc(
        "Put in front of every notice above. It is repeated on every pass forever, so a " +
          "shorter name — or none — buys back a useful amount of a phone screen. The switch " +
          "is separate from the text so turning it off does not throw away what you typed; a " +
          "blank name behaves the same as off."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.showNoticePrefix).onChange(this.#guard(async (v) => {
          this.plugin.settings.showNoticePrefix = v;
          await this.plugin.saveSettings();
        }))
      )
      .addText((t) => {
        let stored = this.plugin.settings.noticePrefix;
        t.setValue(stored);
        this.#stage(t.inputEl, () => t.inputEl.value !== stored, async () => {
          const entered = t.inputEl.value;
          stored = entered;
          this.plugin.settings.noticePrefix = entered;
          await this.plugin.saveSettings();
        });
      });

    if (Platform.isMobile) this.#mobileStatusBarRow(containerEl);
  }

  /**
   * The mobile status bar toggle. Mobile only, because on desktop the bar is already there and
   * an override that does nothing is worse than no setting at all.
   */
  #mobileStatusBarRow(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName("Show the status bar on mobile")
      .setDesc(
        "Obsidian hides the status bar on phones. This forces it back, so sync state is " +
          "readable without notices — necessary if you turn on Silent sync. It overrides " +
          "Obsidian's own layout, so turn it off again if anything looks wrong."
      )
      .addToggle((t) => {
        t.setValue(this.plugin.settings.mobileStatusBar).onChange(this.#guard(async (v) => {
          this.plugin.settings.mobileStatusBar = v;
          await this.plugin.saveSettings();
          this.mobileStatusBarError = this.plugin.applyMobileStatusBar();
          // Redrawn rather than appended: a toggle flipped twice would otherwise stack a
          // second copy of the same complaint under the row.
          this.display();
        }));
      });
    // Said beside the control that caused it rather than in a notice — the user is looking at
    // this row, and a device that just asked for silence would not be shown a notice anyway.
    if (this.mobileStatusBarError !== null) {
      containerEl.createEl("p", { text: this.mobileStatusBarError, cls: "r2do-error" });
    }
  }

  /** The exported log and the two knobs that shape it. */
  #renderTroubleshooting(containerEl: HTMLElement): void {
    this.#heading(containerEl, "Troubleshooting");

    // First, and only while it applies: it is the one row here that changes what sync does.
    // Gated on everything that holds automatic sync, not only an interrupted pass: a failed
    // recovery-record write holds it too, and until the next load this row is its way out.
    if (this.plugin.automaticSyncPaused) {
      new Setting(containerEl)
        .setName(RESUME_AUTOMATIC_LABEL)
        .setDesc(this.plugin.recoveryPaused ? RESUME_AUTOMATIC_DESC : RESUME_AFTER_LOG_FAILURE_DESC)
        .addButton((b) =>
          b.setButtonText(RESUME_AUTOMATIC_LABEL).onClick(this.#guard(async () => {
            await this.plugin.resumeAutomaticSync();
            this.display();
          }))
        );
    }

    new Setting(containerEl)
      .setName("Sync log")
      .setDesc("Writes the recent sync passes to a note in this vault, for troubleshooting.")
      .addButton((b) => b.setButtonText("Export").onClick(this.#guard(() => void this.plugin.exportLog())));

    this.#number(containerEl, {
      name: "Sync log length",
      desc:
        `Passes kept for troubleshooting (${LOG_ENTRIES_RANGE.min}–${LOG_ENTRIES_RANGE.max}). ` +
        "Each entry is small, but they all live in this plugin's data file.",
      value: this.plugin.settings.logEntries,
      range: `${LOG_ENTRIES_RANGE.min}–${LOG_ENTRIES_RANGE.max}`,
      accept: (n) => n >= LOG_ENTRIES_RANGE.min && n <= LOG_ENTRIES_RANGE.max,
      apply: (n) => {
        this.plugin.settings.logEntries = n;
      },
    });

    new Setting(containerEl)
      .setName("Report folder")
      .setDesc(
        "Where Export writes its note. Empty means the vault root. The folder is created " +
          "if it does not exist. Remember it is synced like any other note unless excluded."
      )
      .addText((t) => {
        let stored = this.plugin.settings.logNoteFolder;
        t.setPlaceholder("(Vault root)");
        t.setValue(stored);
        this.#stage(t.inputEl, () => t.inputEl.value.trim() !== stored, async () => {
          const next = t.inputEl.value.trim();
          stored = next;
          t.setValue(next);
          this.plugin.settings.logNoteFolder = next;
          await this.plugin.saveSettings();
        });
      });

    // A vault-hygiene chore rather than a policy choice, which is why it sits here and not
    // among Recovery's progressively destructive rows: it can only remove a folder that a
    // fresh listing proves holds nothing.
    new Setting(containerEl)
      .setName("Remove empty folders")
      .setDesc(
        "Finds folders left holding nothing — usually the old skeleton after a folder was " +
          "moved on another device — and lists them before removing any. Only folders this " +
          "device syncs are offered, and one holding any file, even an excluded one, is kept."
      )
      .addButton((b) =>
        b.setButtonText("Find empty folders").onClick(this.#guard(() => void this.plugin.removeEmptyFolders()))
      );

    // One row: the button is the same conversion on demand, and works with the switch off.
    new Setting(containerEl)
      .setName("Store large Markdown as text")
      .setDesc(
        "Automatically rename Markdown files larger than 1.5 MiB to .txt to reduce Obsidian " +
          "indexing pressure. Contents are unchanged, but Markdown rendering and links to the " +
          "old filename may be affected. Renames are included in normal sync."
      )
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.largeMarkdownAsText)
          .onChange(this.#guard(async (v) => await this.plugin.setLargeMarkdownAsText(v)))
      )
      .addButton((b) =>
        b.setButtonText(LARGE_MD_BUTTON).onClick(this.#guard(() => void this.plugin.renameLargeMarkdownNow()))
      );
  }

  display(): void {
    const { containerEl } = this;
    // Removing a focused field blurs it, and a commit from there must not draw a second page
    // into this one. Whatever it saves is in place before the drawing below begins.
    this.#held = null;
    containerEl.empty();
    this.#held = new ConnectionHold(this.plugin);
    // The controls these referred to are gone; a flush against them would read stale fields.
    this.#pending = [];
    this.#edited = [];

    // The cure, where the problem is. A wrong master key is the one failure a user cannot
    // fix from these fields — server URL and access token do not carry the key — so the
    // action that does fix it belongs above them, not further down the page.
    const mismatch = this.plugin.keyMismatch;
    // A parked token means the address was changed, not that the device is new: the address
    // has to stay in reach, because putting it back is what restores the token.
    const fresh =
      mismatch === null &&
      isUnconfigured(this.plugin.settings) &&
      !this.plugin.hasSuspendedToken;
    if (mismatch !== null) {
      new Setting(containerEl)
        .setName("This device is not set up for this vault")
        .setDesc(
          `${mismatch} Applying a setup link replaces this device's key, server URL and ` +
            "token in one step."
        )
        .addButton((b) =>
          b
            .setButtonText("Paste setup link")
            .setCta()
            .onClick(this.#guard(() => new PasteSetupModal(this.app, this.plugin).open()))
        );
    } else if (fresh) {
      // Never both: the mismatch banner's cure is also "paste a setup link", and two primary
      // buttons doing the same thing on one page is a page that has stopped giving advice.
      this.#renderFirstRun(containerEl);
    }

    if (fresh) {
      // Deliberately NOT the Connection section. Its fields persist on blur, and that is the
      // half-config path this form replaces: URL and token alone used to flip `isUnconfigured`
      // and reveal the whole page with a freshly minted key already in place. On an
      // unconfigured device the form above owns those fields, and only a completed join
      // writes anything.
      this.#renderOverview(containerEl);
      return;
    }

    // Grouped by what each part of the plugin does, so a knob sits with the thing it tunes:
    // the retry count beside the schedule, the history depth beside the history browser, the
    // log length beside the export. The old "Advanced" section grouped by how obscure a
    // setting looked instead, which split every feature across two places on the page.
    this.#renderOverview(containerEl);
    this.#renderConnection(containerEl);
    this.#renderThisDevice(containerEl);
    this.#renderEncryption(containerEl);
    this.#renderScope(containerEl);
    this.#renderHowItSyncs(containerEl);
    this.#renderConflicts(containerEl);
    this.#renderRecovery(containerEl);
    this.#renderNotices(containerEl);
    this.#renderTroubleshooting(containerEl);
  }
}

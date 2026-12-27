// Small helpers and labels that the plugin, its dialogs and its settings tab share.
// Imports `main.ts` for types only: at run time the imports go main -> settings-tab -> modals ->
// ui-common, and never back.

import { Notice, type App, type ButtonComponent, type Vault } from "obsidian";
import type { EncryptionMode } from "./encryption-state";
import { DEFAULT_CONFIG_DIR } from "./paths";
import type LogSyncPlugin from "./main";
import type { Settings } from "./main";

/**
 * The thing a self-hosted sync plugin owes the user in plain words. Shown twice on purpose:
 * as prose on the first-run panel, where it can still change someone's mind about installing
 * this at all, and inside the first-sync gate, where it is answered rather than merely read.
 *
 * It takes the mode because the confidentiality half is only true in one of them. A fixed
 * string promising the server cannot read anything is not a harmless simplification on a
 * plaintext vault — it is a false assurance, made mandatory, moments before the notes are
 * uploaded in the clear. Plaintext devices reach this dialog: `encryptionEnabled` is nothing
 * but the mode, the gate has no mode guard, and `applySetup` copies the mode from the link.
 */
export function dataResponsibility(mode: EncryptionMode): string {
  const shared =
    "Keeping your own backups is yours to do, and nobody else can do it for you: there is " +
    "no operator and no support channel behind this plugin. It is provided as-is, without " +
    "warranty of any kind.";
  return mode === "encrypted"
    ? "R2DO Sync is self-hosted. Your notes live in storage you own and pay for, encrypted " +
        "on this device under a master key that only you hold, so nobody else can read them " +
        `or recover them for you. ${shared} Lose the key and every encrypted snapshot is ` +
        "permanently unreadable."
    : "R2DO Sync is self-hosted, and encryption is turned OFF for this vault. Your notes " +
        "and their file paths are uploaded exactly as they are, so anyone who can read the " +
        "storage bucket — your provider, and anyone holding its credentials — can read " +
        `them. ${shared}`;
}

/**
 * No server URL or no access token means no engine can be built. The settings tab and
 * `#finishRebuild` share this so the page and the engine can never disagree about whether
 * this device is set up — a page claiming otherwise would send the user looking for a bug.
 */
export function isUnconfigured(s: Pick<Settings, "serverUrl" | "accessToken">): boolean {
  return s.serverUrl.trim() === "" || s.accessToken.trim() === "";
}

/**
 * This vault's configuration directory, which the user can rename ("Override config folder").
 * Every rule guarding this plugin's own `data.json` — access token and master key, in plaintext
 * — is keyed on it, so the literal `.obsidian` must never be assumed.
 *
 * `Vault.configDir` is documented and always present in Obsidian; the guard is for test doubles.
 * Falling back to the default cannot un-protect a default vault, because `alwaysSkip` skips the
 * default directory unconditionally whatever the active name is.
 */
export function configDirOf(app: App): string {
  const dir = (app.vault as Partial<Vault> | undefined)?.configDir;
  return typeof dir === "string" && dir.trim() !== "" ? dir : DEFAULT_CONFIG_DIR;
}

/** Said when an answer or an edit was given for a connection this device no longer has. */
export const CONNECTION_CHANGED =
  "R2DO Sync: the connection changed while this was open, so nothing was done. Open it again.";

/**
 * The connection a window, or one drawing of the settings page, was opened for.
 *
 * An address, a token, a key and an encryption mode belong together. A window reads some of
 * them when it opens and the rest when it is answered, and a setup link can replace all four in
 * between, so whatever acts on them asks here first.
 */
export class ConnectionHold {
  #identity: number;

  constructor(private readonly plugin: Pick<LogSyncPlugin, "vaultIdentity">) {
    this.#identity = plugin.vaultIdentity;
  }

  get stale(): boolean {
    return this.#identity !== this.plugin.vaultIdentity;
  }

  /** Whether the work may go on. When it may not, the user is told why nothing happened. */
  check(): boolean {
    if (!this.stale) return true;
    new Notice(CONNECTION_CHANGED, 10_000);
    return false;
  }

  /** After a change that the holder made itself. */
  renew(): void {
    this.#identity = this.plugin.vaultIdentity;
  }
}

/** Backoff between automatic retries. `retryAttempts` takes the first N. */
export const RETRY_DELAYS_MS = [1000, 4000, 15_000, 60_000, 300_000];

export const MAX_RETRY_ATTEMPTS = RETRY_DELAYS_MS.length;

export const RESUME_AUTOMATIC_LABEL = "Resume automatic sync";

export const LARGE_MD_BUTTON = "Rename existing large Markdown";

export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function endpointIdentity(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Marks a button as the destructive choice. `setDestructive` arrived in Obsidian 1.13 and
 * deprecates `setWarning`, but `minAppVersion` here is 1.5.0, so the older call has to stay
 * reachable — hence a runtime check rather than a substitution. Returns the same component so
 * it still composes into the `setButtonText(…).onClick(…)` chains it replaced.
 */
export function markDestructive(button: ButtonComponent): ButtonComponent {
  const modern = button as ButtonComponent & { setDestructive?: () => ButtonComponent };
  if (typeof modern.setDestructive === "function") return modern.setDestructive();
  return button.setWarning();
}

import {
  Notice,
  Platform,
  Plugin,
  TFolder,
  requestUrl,
  setIcon,
  type Vault,
  type TAbstractFile,
} from "obsidian";
import { SettingsStaleError, SyncApi, type HttpClient } from "./api";
import {
  VaultCrypto,
  generateMasterKey,
  generateVaultSalt,
  manifestAad,
  parseMasterKey,
  parseVaultSalt,
  settingsAad,
} from "./crypto";
import {
  activateEncryptionState,
  classifyTransition,
  encryptionReadiness,
  normalizeEncryptionState,
  remoteAdoptableAsTarget,
  remoteManifestMatchesTarget,
  type EncryptionMode,
  type TransitionBase,
  type TransitionOutcome,
} from "./encryption-state";
import {
  conflictSides,
  isResolvable,
  PAIR_CHANGED,
  planResolutionOnDisk,
  pruneResolved,
  type ConflictChoice,
} from "./conflict-resolve";
import { sha256Hex } from "./hash";
import { ObsidianVault } from "./obsidian-vault";
import {
  describeProblems,
  describeRenamed,
  isMarkdownPath,
  obsidianRenameFs,
  renameLargeMarkdown,
  type RenameOutcome,
} from "./large-markdown";
import {
  SyncEngine,
  type ConflictInfo,
  type ContinuityDecision,
  type ContinuitySummary,
  type MassChangeDecision,
  type MassChangeSummary,
  type SyncPassOptions,
  type SyncResult,
} from "./sync";
import {
  DIAGNOSTIC_FILE,
  SyncDiagnostics,
  type DiagnosticStorage,
  type PassToken,
} from "./sync-diagnostics";
import {
  isHistoryGranularity,
  type HistoryGranularity,
} from "./history-groups";
import { refreshPinnedRibbonItem } from "./mobile-navbar";
import { decodeText, type ConflictMode, type FirstSyncNotes } from "./merge";
import {
  MAX_LOG_ENTRIES,
  appendLog,
  entryFromError,
  entryFromResult,
  formatLogNote,
  relativeTime,
  describeHead,
  describePass,
  type SyncLogEntry,
} from "./log";
import {
  announcePass,
  announceStart,
  conflictReport,
  noticeAllowed,
  passNoticeLevel,
  passChangedSomething,
  resolveNoticeLevel,
  resolveNoticeStart,
  shortSnapshot,
  DEFAULT_NOTICE_LEVEL,
  DEFAULT_NOTICE_START,
  DEFAULT_ALWAYS_REPORT_MANUAL,
  LEGACY_NOTICE_KEYS,
  type NoticeCategory,
  type NoticeLevel,
} from "./notify";
import {
  MobileStatusBar,
  describeFailure,
  domMobileChrome,
} from "./mobile-status-bar";
import {
  alwaysSkip,
  ancestorDirs,
  isConfigPath,
  makeFolderScopeFilter,
  parseGlobs,
  pathError,
  DEFAULT_CONFIG_DIR,
} from "./paths";
import { DEFAULT_LANES, mapPool } from "./pool";
import { SyncScheduler, type ExclusiveHooks } from "./queue";
import {
  SETUP_ACTION,
  decodeSetupPayload,
  normalizeServerUrl,
  type SetupPayload,
} from "./setup-link";
import {
  applySharedSettings,
  extractSharedSettings,
  isNewerRev,
  isSettingsDoc,
  reconcileVaultSalt,
  sharedFingerprint,
  type SaltReconciliation,
  type SettingsDoc,
  type SettingsRev,
} from "./settings-doc";
import { parseFileEntries, type StateStore, type SyncState } from "./types";
import type { SyncMode } from "./sync-policy";
import {
  dataResponsibility,
  isUnconfigured,
  configDirOf,
  RETRY_DELAYS_MS,
  RESUME_AUTOMATIC_LABEL,
  LARGE_MD_BUTTON,
  message,
  endpointIdentity,
  ConnectionHold,
} from "./ui-common";
import {
  MassChangeModal,
  ContinuityModal,
  PreviewModal,
  HistoryModal,
  ConflictReportModal,
  ConfirmModal,
  BackupKeyModal,
  DeviceSetupModal,
  ApplySetupModal,
  PasteSetupModal,
} from "./modals";
import { LogSyncSettingTab } from "./settings-tab";

// Names that moved to files of their own and stay importable from here.
export {
  type JoinDraft,
  emptyJoinDraft,
  RESUME_AUTOMATIC_DESC,
  RESUME_AFTER_LOG_FAILURE_DESC,
  LogSyncSettingTab,
} from "./settings-tab";
export {
  continuityBody,
  type HistoryDeps,
  describeChanges,
  describeChangedFile,
  describeGroup,
  parseDateField,
  HistoryModal,
  SnapshotModal,
  unsyncedWarning,
  unsyncedPathNote,
  describeRestore,
  RestoreDestinationModal,
  ConflictReportModal,
  DeviceSetupModal,
  ApplySetupModal,
  PasteSetupModal,
} from "./modals";
export {
  dataResponsibility,
  isUnconfigured,
  MAX_RETRY_ATTEMPTS,
  RESUME_AUTOMATIC_LABEL,
  markDestructive,
} from "./ui-common";

export interface Settings {
  serverUrl: string;
  accessToken: string;
  deviceName: string;
  /** Base64 vault master key. Non-empty means end-to-end encryption is on. */
  masterKey: string;
  /** Explicit mode: an empty key is never interpreted as consent to upload plaintext. */
  encryptionMode: EncryptionMode;
  /** Encrypted sync stays disabled until the operator confirms the key was backed up. */
  masterKeyBackedUp: boolean;
  /** Public PBKDF2 salt shared by the vault; not a secret and never a passphrase. */
  vaultSalt: string;
  excludes: string;
  /** Empty means whole vault; otherwise only matching paths are tracked by this device. */
  onlyPaths: string;
  syncMode: SyncMode;
  /** Opt-in `.obsidian/**` scanning; the plugin's own directory remains hard-excluded. */
  syncConfigDir: boolean;
  debounceSeconds: number;
  intervalMinutes: number;
  syncOnStartup: boolean;
  /**
   * Minutes since the last pass before returning to the app starts a sync. `0` never does.
   *
   * Mobile only — that is where `visibilitychange` is registered, because a phone resumes far
   * more than it starts. Its own value rather than a share of `intervalMinutes`: the event
   * fires for screen unlocks and OS sheets too, so tying the two made a short sync interval
   * quietly multiply the number of passes a day of ordinary phone use produced.
   */
  resumeSyncMinutes: number;
  maxBlobMB: number;
  /** Share of the vault a pull may delete or overwrite before asking. 100 disables. */
  protectPercent: number;
  /** Unmergeable pairs: park the loser as a copy, or let newest/largest overwrite. */
  conflictMode: ConflictMode;
  /** A note that differs at a device's first sync: one note with both, or a conflict. */
  firstSyncNotes: FirstSyncNotes;
  /** Files handled at once per phase. Device-local: a phone wants fewer than a desktop. */
  lanes: number;
  /** Passes kept in the log. Larger means a longer trail and a larger `data.json`. */
  logEntries: number;
  /** Rows the history browser lists — one per sync, per day or per week. */
  historyLimit: number;
  /**
   * The unit those rows count in. Device-local, like `lanes` and the notice level: it is a
   * view preference, and "days on my phone, every sync on my desktop" is an ordinary thing to
   * want. `historyLimit` stays shared because it is a cost, not a view.
   */
  historyGranularity: HistoryGranularity;
  /** Automatic retries after a failed pass, before it is reported and left alone. */
  retryAttempts: number;
  /** Folder the exported report is written to. Empty means the vault root. */
  logNoteFolder: string;
  /**
   * Name put in front of every sync notice, and whether to use it at all.
   *
   * A field rather than a constant because the name is repeated on every pass forever, and on a
   * phone it is a meaningful share of a small screen. `showNoticePrefix` is separate from an
   * empty string so that turning it off does not destroy whatever was typed there.
   */
  noticePrefix: string;
  showNoticePrefix: boolean;
  /**
   * How much sync says on its own initiative — one ordered choice, not a toggle per topic.
   * `notify.ts` holds the ladder and the reasoning.
   */
  noticeLevel: NoticeLevel;
  /**
   * The "syncing…" opener, for a pass the user started. Outside the ladder on purpose: it
   * answers a click, which is the one thing the levels never govern.
   */
  notifyOnStart: boolean;
  /**
   * Whether a pass the user ran by hand reports itself whatever `noticeLevel` says — the
   * opener when it starts, the summary and any problem when it ends. Outside the ladder for
   * the same reason the opener is: the levels govern sync nobody asked for. `notify.ts` holds
   * the argument.
   */
  alwaysReportManualSync: boolean;
  /** List the changed files in the notice, not just how many files and lines moved. */
  verboseSyncNotice: boolean;
  /**
   * Put the snapshot the vault is on into the pass notice, on **every** pass rather than only
   * one that committed. Independent of `verboseSyncNotice`, which carries the id of a snapshot
   * a commit produced and so is silent on exactly the passes where the question is hardest to
   * answer from the screen.
   */
  showHeadInNotice: boolean;
  /**
   * Force Obsidian's hidden status bar visible on mobile. Off by default: it overrides
   * Obsidian's own layout, so it is opt-in and reversible.
   */
  mobileStatusBar: boolean;
  /** Share vault-wide settings (excludes, thresholds, intervals, …) between devices. */
  syncSettings: boolean;
  /**
   * One-time per-device consent to the first sync. The first pass on a fresh device
   * reconciles two vaults that both already hold real files; the key-backup gate protects
   * the key, and the mass-change guard only fires *during* a pass. Device-local, because
   * each device reconciles its own copy exactly once.
   */
  firstSyncAcknowledged: boolean;
  /**
   * The endpoint (`endpointIdentity`) whose shared settings this device has accepted in the
   * authenticated v3 format — by decrypting one under the vault key, or by publishing one.
   * Empty: never. While it names the current endpoint and the vault is encrypted, a v2 or v1
   * document is refused: v2 authenticates nothing around its ciphertext, so anyone with the
   * sync token could replay a captured old policy under a revision of their choosing.
   *
   * Device-local and never shared (`SharedSettings` is a whitelist). Kept inside `settings`
   * rather than beside it because 1.1.7 carries unknown `settings` keys through a load and
   * save but drops unknown top-level ones, so a rollback and return keeps the latch. A key
   * rotation keeps it too; only a different endpoint — a different vault — leaves it inert.
   */
  authenticatedSettingsEndpoint: string;
  /**
   * Rename Markdown over 1.5 MiB to `.txt` automatically (`large-markdown.ts`). Device-local,
   * because it relieves this device's indexer. The explicit rename button ignores it.
   */
  largeMarkdownAsText: boolean;
  /** Where this key was set or last used to sync a snapshot. */
  keyEndpoint?: string;
  /** A manual URL correction keeps these values locally, not as a policy to seed. */
  carriedPolicy?: string;
  /** Revision opened before migration; zero also covers a confirmed absence. */
  rewritePolicyRev?: number;
  /** A first pass approved but not yet completed must be confirmed again on restart. */
  firstPassPending?: boolean;
  /** Path-free local obligations. Older releases carry unknown settings through a save. */
  automaticWork?: "event" | "cooldown" | "audit";
}

export const DEFAULT_SETTINGS: Settings = {
  serverUrl: "",
  accessToken: "",
  deviceName: "device",
  masterKey: "",
  encryptionMode: "encrypted",
  masterKeyBackedUp: false,
  vaultSalt: "",
  excludes: ".trash/**",
  onlyPaths: "",
  syncMode: "two-way",
  syncConfigDir: false,
  debounceSeconds: 3,
  intervalMinutes: 15,
  syncOnStartup: true,
  // 15 was the old hardcoded fallback for a vault with no interval set. As a real default it
  // also stops a short `intervalMinutes` from setting the resume rate, which is the change
  // someone syncing every 3 minutes will actually feel.
  resumeSyncMinutes: 15,
  maxBlobMB: 90,
  protectPercent: 50,
  conflictMode: "keep-both",
  firstSyncNotes: "combine",
  lanes: DEFAULT_LANES,
  logEntries: MAX_LOG_ENTRIES,
  historyLimit: 40,
  // Days, because a vault committing a dozen times a day buries its own past under forty sync
  // rows — about three days of it. Every sync is one click away in the window.
  historyGranularity: "day",
  retryAttempts: 3,
  logNoteFolder: "",
  noticePrefix: "Cloudflare R2DO Sync",
  showNoticePrefix: true,
  noticeLevel: DEFAULT_NOTICE_LEVEL,
  notifyOnStart: DEFAULT_NOTICE_START,
  alwaysReportManualSync: DEFAULT_ALWAYS_REPORT_MANUAL,
  // Off: the compact summary already says how many files and lines moved each way, and a named
  // list is the one notice shape that can run to a dozen lines on a first sync. Knock-on worth
  // knowing: the snapshot id rides on the verbose form, so a default pass notice carries no id.
  // Every id that IS shown, anywhere, is the 7-character form; the exported log keeps all 26.
  verboseSyncNotice: false,
  // Off, like the verbose list and for the same reason: it is a line added to every pass
  // notice forever, and most passes are ones where nobody is asking which snapshot they are
  // on. One switch away for anyone who wants the vault's version in front of them.
  showHeadInNotice: false,
  mobileStatusBar: false,
  syncSettings: true,
  firstSyncAcknowledged: false,
  authenticatedSettingsEndpoint: "",
  largeMarkdownAsText: true,
};

/**
 * Whether this device still owes the one-time "back up the vault first" acknowledgement.
 * A device that already holds a synced snapshot has nothing left to warn about: its first
 * reconciliation happened, whether or not this gate existed at the time.
 */
export function needsFirstSyncConsent(opts: {
  acknowledged: boolean;
  hasSyncedSnapshot: boolean;
}): boolean {
  return !opts.acknowledged && !opts.hasSyncedSnapshot;
}

/** Even the same address may now serve an unrelated root. Retain only
 * the merge evidence, including across a second link before the first pass. */
function setupState(state: SyncState | null): SyncState | null {
  if (!state) return null;
  let setupBase = state.setupBase;
  if (state.lastSyncedHead !== null) {
    const files = { ...state.files };
    const aliases = { ...state.aliases };
    for (const path of state.remoteOnly ?? []) {
      delete files[path];
      delete aliases[path];
    }
    if (!Object.keys(files).length) return null;
    setupBase = { files, keyId: state.keyId, aliases };
  }
  return setupBase ? { lastSyncedHead: null, files: {}, setupBase } : null;
}

/**
 * The one-time first-sync gate, one paragraph per entry. Exported as data so a test can prove
 * the disclaimer is actually in the dialog the user has to answer, rather than only in the
 * panel they may never look at.
 */
export function firstSyncConsentBody(
  mode: EncryptionMode,
  server = "",
  policy: FirstPassPolicy = DEFAULT_SETTINGS
): readonly string[] {
  return [
    firstPassParagraph(policy),
    ...scopeParagraph(policy),
    ...destinationParagraph(server),
    dataResponsibility(mode),
  ];
}

/** The settings that decide what a first pass does to the files on each side. */
type FirstPassPolicy = Pick<
  Settings,
  "syncMode" | "conflictMode" | "firstSyncNotes" | "onlyPaths" | "excludes" | "syncConfigDir"
> & { hasSetupBase?: boolean };

function firstPassParagraph({ syncMode, conflictMode, firstSyncNotes, hasSetupBase }: FirstPassPolicy): string {
  if (syncMode === "push-only") {
    // The conflict setting has no say here: uploading always keeps the remote's version.
    return (
      "This device only uploads. The first pass publishes everything here and writes nothing " +
      "into this vault. Where the remote holds a different version of a file, that version is " +
      "kept in the vault's snapshot beside yours."
    );
  }
  const direction =
    syncMode === "pull-only"
      ? "This device only downloads. The first pass writes everything the remote holds into " +
        "this vault and publishes nothing from here."
      : "This device has just been connected to this vault, so the first pass reconciles two " +
        "collections of real files: everything the remote holds is merged into this vault, and " +
        "everything here is published.";
  const undo =
    "copy of this vault is the only thing that makes a bad first pass fully undoable. Make one " +
    "now if you have not.";
  if (firstSyncNotes === "conflict") {
    if (hasSetupBase) {
      const resolution = conflictMode === "keep-both"
        ? "both versions are kept"
        : `the ${conflictMode} version is kept and the other is overwritten`;
      return `${direction} This device uses the version it last synced to take changes made on one ` +
        "side or merge independent edits. If edits cannot be merged, or two nonblank notes " +
        `differ without a known common version, ${resolution}. A ${undo}`;
    }
    return conflictMode === "keep-both"
      ? `${direction} Notes that differ are not combined: both versions are kept, but a ${undo}`
      : `${direction} This vault is set to keep the ${conflictMode} version of a note that ` +
        `differs, and the other version is overwritten. A ${undo}`;
  }
  if (conflictMode !== "keep-both") {
    return (
      `${direction} This vault is set to keep the ${conflictMode} version when a note cannot be ` +
      `merged, and the other version is overwritten. A ${undo}`
    );
  }
  const kept = syncMode === "pull-only" ? "in both versions" : "on both sides";
  return `${direction} Notes that cannot be merged are kept ${kept}, but a ${undo}`;
}

/** What the first pass covers, where that is not what a new device starts with. */
function scopeParagraph({ onlyPaths, excludes, syncConfigDir }: FirstPassPolicy): string[] {
  const only = parseGlobs(onlyPaths).join(", ");
  const out = parseGlobs(excludes).join(", ");
  const sentences = [
    ...(only === "" ? [] : [`Only these paths sync: ${only}.`]),
    ...(out === "" || out === parseGlobs(DEFAULT_SETTINGS.excludes).join(", ")
      ? []
      : [`These paths are left out: ${out}.`]),
  ];
  if (syncConfigDir) sentences.push(sentences.length === 0
    ? "The Obsidian configuration folder syncs too."
    : "Of the Obsidian configuration folder, only what these paths allow syncs.");
  return sentences.length === 0 ? [] : [sentences.join(" ")];
}

/**
 * Where the first pass goes, named in the dialog that consents to it. A setup link sets the
 * server along with everything else, so without this the user agrees to publish the vault
 * without being told to whom. Origin only: the path, query and fragment are not the
 * destination's identity, and nothing here may carry the access token.
 */
export function serverOrigin(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
}

function destinationParagraph(server: string): string[] {
  return server === "" ? [] : [`This first sync is with the server at ${server}.`];
}

/**
 * The first-sync gate for a device that has nothing of its own yet — a fresh install that has
 * just been handed a setup link or a scanned code.
 *
 * The ordinary gate above asks the user to weigh a merge of two real vaults and to take a
 * backup first. Neither applies here: there is nothing on this device to lose, nothing of its
 * own to publish, and the pass is downgraded to pull-only so that stays true. Asking the
 * general question anyway would be describing a risk this case does not carry, which is how a
 * dialog teaches people to click through dialogs.
 */
export function emptyVaultConsentBody(mode: EncryptionMode, server = "", policy: FirstPassPolicy = DEFAULT_SETTINGS): readonly string[] {
  return [
    "This vault has no notes of its own yet, so this first sync only downloads: the vault's " +
      "files are written here, and nothing on this device is published. Once it finishes, " +
      "this device syncs in both directions like any other.",
    ...destinationParagraph(server),
    ...scopeParagraph(policy),
    dataResponsibility(mode),
  ];
}

interface PersistedData {
  settings: Settings & { workOwner?: string; rewriteSourceKey?: string };
  state: SyncState | null;
  /** Endpoint whose manifest head/file cache the state belongs to. */
  stateServerUrl?: string;
  /** Inactive while an address is being corrected. Never an active credential on rollback. */
  suspendedToken?: { endpoint: string; token: string } | null;
  /** Recent passes, newest first — the answer to "when did it stop working?". */
  log?: SyncLogEntry[];
  lastSuccessAt?: number;
  lastFailureAt?: number;
  /** Last shared-settings doc this device agreed with (applied or published). */
  sharedSettings?: { rev: SettingsRev; fingerprint: string } | null;
  /** Conflicts from the most recent pass that had any, for the review command. */
  lastConflicts?: ConflictInfo[];
  /** Crash-resumable target while the remote snapshot is transformed under a new mode/key. */
  pendingEncryptionTransition?: PendingEncryptionTransition | null;
}

interface PendingEncryptionTransition {
  mode: EncryptionMode;
  key: string;
  backedUp: boolean;
  vaultSalt: string;
}

/** Newline, spelled without a source escape so no tool can flatten it into the file. */
const NL = String.fromCharCode(10);

/** How often the status bar re-renders so "synced 3m ago" keeps counting up. */
const STATUS_REFRESH_MS = 30_000;

/**
 * How long the "syncing…" notice stays up at minimum. A pass on an up-to-date vault is over in
 * a few hundred milliseconds, and a notice that appears and vanishes inside that window reads
 * as no notice at all — the answer to "did my tap register" has to be legible.
 */
const MIN_START_NOTICE_MS = 1500;

/**
 * The command a hotkey is worth having. Named once because the hotkey manager keys bindings by
 * the *qualified* id (`<plugin id>:sync-now`), so a rename here would silently orphan a binding.
 */
/**
 * Why a conflict cannot be resolved while one of the three whole-vault rewrites runs.
 *
 * Each names the operation and what to do, because the alternative — queueing the choice
 * behind work that can take minutes — is the unresponsive button this serialisation exists to
 * remove. Each is shown to the user verbatim, so they are sentences, not codes.
 */
const ENCRYPTION_REWRITE_BLOCK =
  "Encryption is being changed, which rewrites every file on the remote. Wait for it to " +
  "finish, then resolve this conflict.";
/** A migration that reported a failure, but whose commit the remote proves landed. */
const ENCRYPTION_CHANGE_LANDED =
  "R2DO Sync: the encryption change reported an error, but the remote shows it finished, so " +
  "this device now uses the new setting.";
/** Appended when a failed migration cannot be shown either to have landed or not to have. */
const ENCRYPTION_CHANGE_KEPT =
  "The remote could not confirm whether the change landed, so this device keeps its current " +
  "key and the pending change, and checks again the next time R2DO Sync starts.";
/**
 * A resumed change whose remote head proves neither completion nor the old mode: typically a
 * header claiming the new key that does not authenticate under it.
 */
const ENCRYPTION_RESUME_UNVERIFIED =
  "R2DO Sync could not confirm that the interrupted encryption change finished: the remote " +
  "snapshot does not prove it was written by this change. This device keeps its current key " +
  "and the pending change, and checks again when you run \"Sync now\". If the vault was " +
  "changed from another device, apply a setup link from that device instead.";
const FORCE_PULL_BLOCK =
  "The remote is being pulled over this vault. Wait for it to finish, then resolve this " +
  "conflict — the pull may already have settled it.";
const RESTORE_ALL_BLOCK =
  "A snapshot is being restored over this vault. Wait for it to finish, then resolve this " +
  "conflict — the restore may already have settled it.";

const SYNC_COMMAND = "sync-now";
/** Private provenance on scheduler requests; UI state is not a reliable pass origin. */
const MANUAL_SYNC = Symbol("manual-sync");

function isManualSync(opts?: SyncPassOptions): boolean {
  return opts !== undefined && MANUAL_SYNC in opts;
}

function manualPass(opts: SyncPassOptions): SyncPassOptions {
  const marked = { ...opts, [MANUAL_SYNC]: true };
  return marked;
}

// Interrupted-sync cooldown prose, lead-authored and used verbatim
// (docs/261013-fix-AUTO_CONTINUE_AFTER_INTERRUPTED_SYNC.md).

/** `15 minutes`, `30 minutes`, `1 hour`, `2 hours` or `4 hours` — every wait `cooldownMs` gives. */
function cooldownWaitText(waitMs: number): string {
  const minutes = Math.round(waitMs / 60_000);
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

/** Raised once, on the load that starts a cooldown. */
export function recoveryCooldownNotice(streak: number, waitMs: number): string {
  return (
    `R2DO Sync: the last ${streak} syncs did not finish, so automatic sync waits ` +
    `${cooldownWaitText(waitMs)} before trying again. Sync now still runs one right away.`
  );
}
export const RECOVERY_PAUSED_STATUS = "automatic sync waiting";
// Recovery-logging prose, unchanged (docs/260925-fix-RECOVERY_RESUME_AFTER_READ_FAILURE.md).
export const RECOVERY_LOG_FAILED_STATUS = "automatic sync paused";
export const RECOVERY_LOG_FAILED_NOTICE =
  "R2DO Sync: recovery logging failed, so automatic sync is stopped. Use Resume automatic " +
  "sync in the Troubleshooting settings to retry or set aside an unreadable record.";

/**
 * An automatic pass reached the engine seam while automatic sync is cooling down or recovery
 * logging is broken. Every trigger is gated before this; the seam refuses too, so a debounce
 * that was already armed cannot slip through. Not a sync failure, so it is not reported as one.
 */
class AutomaticSyncBlockedError extends Error {}

/** Coarse platform identity for the recovery record; never a device name. */
function platformLabel(): string {
  const os = Platform.isIosApp
    ? "ios"
    : Platform.isAndroidApp
      ? "android"
      : Platform.isMacOS
        ? "macos"
        : Platform.isWin
          ? "windows"
          : Platform.isLinux
            ? "linux"
            : "other";
  return `${os}-${Platform.isMobile ? "mobile" : "desktop"}`;
}
/** The oversized-Markdown rename, in the lead-authored wording. */
const LARGE_MD_WORKING = "R2DO Sync: looking for Markdown files larger than 1.5 MiB…";
const LARGE_MD_NONE = "R2DO Sync: no oversized Markdown files to rename";
const LARGE_MD_RENAMED = "R2DO Sync: renamed ";
const LARGE_MD_FAILED = "R2DO Sync could not rename oversized Markdown: ";

/**
 * The one shared-settings failure with a specific cure: this device holds a key the vault
 * does not know. Distinguished from every other cause so the settings tab can offer the fix
 * (import the key from a working device) instead of only reporting the symptom.
 */
class WrongVaultKeyError extends Error {}

/**
 * The answer to the first-sync gate: whether to run at all, and whether this one pass is a
 * download. `pullOnly` is only ever true for the pass that immediately follows.
 */
interface FirstSyncConsent {
  proceed: boolean;
  pullOnly: boolean;
}

/** Obsidian's requestUrl bypasses CORS, which plain fetch cannot do on mobile. */
const obsidianHttp: HttpClient = async (url, req) => {
  const res = await requestUrl({
    url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    throw: false,
  });
  return {
    status: res.status,
    headers: res.headers,
    text: async () => res.text,
    // Obsidian types `res.json` as `any`. `HttpResponse.json()` promises `unknown`, and
    // returning `any` through it silently re-opens every validated call site in `api.ts`.
    // The access stays inside the arrow so evaluation timing is unchanged.
    json: async (): Promise<unknown> => res.json,
    arrayBuffer: async () => res.arrayBuffer,
  };
};

/** A retired pull may already hold downloaded bytes when the vault changes. */
class BoundVault extends ObsidianVault {
  constructor(app: Plugin["app"], lanes: number, private readonly current: () => void) {
    super(app, lanes);
  }

  #guard(check?: () => Promise<void>) {
    this.current();
    return async () => {
      await check?.();
      this.current();
    };
  }

  override write(path: string, bytes: Uint8Array, check?: () => Promise<void>): Promise<void> {
    return super.write(path, bytes, this.#guard(check));
  }

  override remove(path: string, check?: () => Promise<void>): Promise<void> {
    return super.remove(path, this.#guard(check));
  }

  override removeFolderIfEmpty(path: string): Promise<boolean> {
    this.current();
    return super.removeFolderIfEmpty(path);
  }
}

export default class LogSyncPlugin extends Plugin {
  settings: Settings = { ...DEFAULT_SETTINGS };
  #state: SyncState | null = null;
  #scheduler: SyncScheduler | null = null;
  #engine: SyncEngine | null = null;
  #generation = 0;
  // Rebuilding for a preference keeps the identity. Setup, even with identical fields, does not.
  #identity = 0;
  #credentials = this.#currentCredentials();
  #workOwner: Promise<string> | null = null;
  #suspendedToken: PersistedData["suspendedToken"] = null;
  #settingTab: LogSyncSettingTab | null = null;

  /** The address is being corrected, not necessarily a first-time setup. */
  get hasSuspendedToken(): boolean {
    return this.#suspendedToken != null;
  }

  #currentCredentials() {
    const { serverUrl, accessToken, masterKey, encryptionMode } = this.settings;
    return { endpoint: endpointIdentity(serverUrl), accessToken, masterKey, encryptionMode };
  }

  // A legacy setup replaces the credentials and stateServerUrl but carries unknown
  // settings forward. Bind those obligations without saving another copy of the secrets.
  #workFingerprint(): Promise<string> {
    if (this.#workOwner) return this.#workOwner;
    const { endpoint, accessToken, masterKey, encryptionMode } = this.#credentials;
    const identity = JSON.stringify([endpoint, accessToken, masterKey, encryptionMode]);
    this.#workOwner = sha256Hex(new TextEncoder().encode(identity));
    return this.#workOwner;
  }

  #bindIdentity(setup = false): void {
    const old = this.#credentials;
    const next = this.#currentCredentials();
    if (!setup && next.endpoint === old.endpoint && next.accessToken === old.accessToken &&
        next.masterKey === old.masterKey && next.encryptionMode === old.encryptionMode) return;
    // Only activation of this recovery's own target can take the waiting
    // manual request across an identity change.
    const target = this.#recovery?.target;
    if (setup || next.endpoint !== old.endpoint || next.accessToken !== old.accessToken ||
        next.masterKey !== target?.key || next.encryptionMode !== target.mode) this.#recovery = null;
    this.#credentials = next;
    this.#workOwner = null;
    this.#identity++;
    this.#settingsLane = Promise.resolve();
    this.#policyAbsent = false;
    this.#interactive = 0;
    this.#firstSyncModalOpen = false;
    this.#backupModalOpen = false;
    this.#keyMismatch = null;
    this.#warnedSettingsDowngrade = false;
    if (this.#settingsPushTimer !== null) window.clearTimeout(this.#settingsPushTimer);
    this.#settingsPushTimer = null;
  }

  /** Capture when an action starts, including actions awaiting a dialog answer. */
  get vaultIdentity(): number {
    return this.#identity;
  }

  #checkIdentity(identity: number): void {
    if (identity !== this.vaultIdentity || this.#unloaded) throw new Error("sync configuration changed");
  }

  #boundHttp(identity = this.#identity): HttpClient {
    return async (url, req) => {
      this.#checkIdentity(identity);
      const res = await obsidianHttp(url, req);
      this.#checkIdentity(identity);
      return res;
    };
  }

  #schedulerDrain: Promise<void> = Promise.resolve();
  /**
   * Why a whole-vault rewrite currently forbids a conflict resolution, or null.
   *
   * The engine has its own one-operation-at-a-time mutex, but `restoreAll`, `forcePull` and
   * `migrateEncryption` write the vault *through* it while a conflict choice writes through
   * `ObsidianVault` directly — so that mutex cannot see the second writer, and the scheduler
   * lane cannot either, because none of the three is a sync pass. This holds a sentence rather
   * than a flag so the refusal names what is happening instead of leaking an internal error.
   */
  #vaultRewrite: string | null = null;
  #persistChain: Promise<void> = Promise.resolve();
  #stateServerUrl = "";
  #statusBar: HTMLElement | null = null;
  #ribbon: HTMLElement | null = null;
  /** The mobile status-bar override, built only on mobile and only while it is switched on. */
  #mobileStatusBar: MobileStatusBar | null = null;
  /** The live periodic-sync timer and the interval it was built from, so a change can replace it. */
  #autoSyncTimer: number | null = null;
  #autoSyncMinutes = 0;
  /**
   * Whether Obsidian's layout is ready, which is when automatic sync may start.
   *
   * Before it, the vault is still loading and fires `create` for every existing file (see
   * `Vault.on("create")` in obsidian.d.ts), so a vault event is not evidence of an edit. Those
   * events used to schedule an ordinary debounced pass, which then ran in the middle of the
   * app's own startup whenever layout took longer than the debounce — and ran with "Sync on
   * startup" off. Only automatic triggers wait for this; a sync the user starts does not.
   */
  #layoutReady = false;
  /**
   * A vault event arrived before layout-ready. It cannot be told apart from the load burst, so
   * instead of a pass it leaves a full audit owed, which the next pass of any kind pays.
   */
  #auditOwed = false;
  #eventOwed = false;
  #journalVersion = 0;

  #rememberWork(): void {
    void this.#persist().catch((error: unknown) => {
      this.#sayUnwatched("problems", `error: ${message(error)}`, 10_000);
    });
  }

  /** The next pass must cover the whole vault, but this alone must not start one. */
  #oweAudit(): void {
    if (this.#auditOwed) return;
    this.#auditOwed = true;
    this.#rememberWork();
  }

  #resetWork(): void {
    this.#auditOwed = false;
    this.#eventOwed = false;
    this.#cooldownPaid = this.#cooldownRefused;
    this.#largeMdPending.clear();
    this.#largeMdFullOwed = true;
    if (this.#cooldownTimer !== null) window.clearTimeout(this.#cooldownTimer);
    this.#cooldownTimer = null;
  }

  #resumeWork(): void {
    if (!this.#layoutReady || this.#unloaded || this.#pendingEncryptionTransition || this.#needsConsent()) return;
    if (this.#cooldownOwed) this.#armOwedPass();
    else if (this.#eventOwed) {
      if (this.automaticSyncPaused) this.#oweAfterCooldown();
      else this.#scheduler?.notifyChange();
    }
  }

  /**
   * The recovery record: an active marker around every scheduled pass, the streak of passes
   * that never settled, and the cooldown a long streak starts. Loaded before any automatic
   * trigger is registered.
   */
  #diagnostics: SyncDiagnostics | null = null;
  /** Markdown paths from vault events and pulls, owed an oversized-Markdown check. */
  readonly #largeMdPending = new Set<string>();
  /** The one whole-vault sweep a load owes, paid once layout is ready and automation allows. */
  #largeMdFullOwed = true;
  /** A drain is already queued, so further events only add paths for it to take. */
  #largeMdDrainQueued = false;
  /** Destinations and matching sources of our renames; an unrelated event must not be hidden. */
  readonly #ownRenames = new Map<string, string>();
  /**
   * Maintenance that started while no scheduler existed. Every pass, and every maintenance
   * entry in a scheduler's lane, waits for it first, so the two lanes never overlap.
   */
  #localMaintenance: Promise<void> = Promise.resolve();
  #unloaded = false;

  #log: SyncLogEntry[] = [];
  #lastSuccessAt: number | undefined;
  #lastFailureAt: number | undefined;
  #sharedSettings: { rev: SettingsRev; fingerprint: string } | null = null;
  #settingsPushTimer: number | null = null;
  #settingsLane = Promise.resolve();
  #policyAbsent = false;
  // Private, local and bound to the rewrite's owner. Empty means the source
  // was plaintext. Never expose a retired key through the active settings.
  #rewriteSourceKey: string | undefined;

  #finishPolicyRewrite(): void {
    delete this.settings.rewritePolicyRev;
    this.#rewriteSourceKey = undefined;
  }
  /**
   * Automatic requests (startup, resume, timer, file event) a recovery cooldown refused, as a
   * running count; `#cooldownPaid` is the count the newest completed pass covered. While it is
   * ahead, one full-audit automatic pass is owed. Without this a device with periodic sync off
   * would sit on the refused edits until some unrelated trigger came along. A pass covers only
   * the refusals made before it started — the engine journals its paths at pass start — so an
   * edit refused while a manual pass is mid-commit still owes a pass of its own.
   */
  #cooldownRefused = 0;
  #cooldownPaid = 0;
  /** One-shot timer for the owed pass: at the cooldown's deadline, or at once once it ended. */
  #cooldownTimer: number | null = null;

  get #cooldownOwed(): boolean {
    return this.#cooldownRefused > this.#cooldownPaid;
  }
  #lastConflicts: ConflictInfo[] = [];
  #pendingEncryptionTransition: PendingEncryptionTransition | null = null;
  #backupModalOpen = false;
  #recovery: { target: PendingEncryptionTransition; manual: boolean; done: Promise<boolean> } | null = null;
  #firstSyncModalOpen = false;
  /**
   * Why this device is rejected by the vault when the cause is a wrong master key, which is
   * the one sync failure with a specific cure (import the key from a working device). Held in
   * memory only: it is a fact about the remote, so it is re-established by the next pass
   * rather than restored from disk where it could go stale.
   */
  #keyMismatch: string | null = null;
  /** One warning per load for refused pre-v3 settings documents; the refusal itself repeats. */
  #warnedSettingsDowngrade = false;
  /** Set while a sync the user asked for is running, so guards may raise a modal. */
  #interactive = 0;
  #phase:
    | "idle"
    | "syncing"
    | "halted"
    | "decision"
    | "unconfigured"
    | "backup-required"
    | "first-sync" = "idle";
  #progress: string | null = null;

  async onload(): Promise<void> {
    const data = (await this.loadData()) as PersistedData | null;
    const savedSettings = data?.settings ?? null;
    const { workOwner, rewriteSourceKey, ...fields } = savedSettings ?? {};
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...fields,
      ...normalizeEncryptionState(savedSettings),
    };
    // Exact legacy default only: config-directory gating is now a dedicated confirmed
    // toggle. Preserve every custom exclude list verbatim.
    if (this.settings.excludes === ".obsidian/**\n.trash/**") {
      this.settings.excludes = ".trash/**";
    }
    // A hand-edited or downgraded `data.json` can name a unit this build does not have. Left
    // alone it would fall through to weeks and silently show a history nobody asked for.
    if (!isHistoryGranularity(this.settings.historyGranularity)) {
      this.settings.historyGranularity = DEFAULT_SETTINGS.historyGranularity;
    }
    if (typeof this.settings.largeMarkdownAsText !== "boolean") {
      this.settings.largeMarkdownAsText = DEFAULT_SETTINGS.largeMarkdownAsText;
    }
    if (typeof this.settings.authenticatedSettingsEndpoint !== "string") {
      this.settings.authenticatedSettingsEndpoint = DEFAULT_SETTINGS.authenticatedSettingsEndpoint;
    }
    // The five per-category notice booleans became one level in 0.7.2. Resolved from the SAVED
    // object rather than from `this.settings`, because the spread above has already merged the
    // new defaults in and "absent" would no longer be distinguishable from "chosen". The old
    // keys are then deleted so a value nothing reads any more cannot be picked up by something
    // written later, and so `data.json` stops carrying them forward forever.
    const legacy = savedSettings as Record<string, unknown> | null;
    this.settings.noticeLevel = resolveNoticeLevel(legacy);
    this.settings.notifyOnStart = resolveNoticeStart(legacy);
    for (const key of LEGACY_NOTICE_KEYS) {
      delete (this.settings as unknown as Record<string, unknown>)[key];
    }
    this.#stateServerUrl = endpointIdentity(this.settings.serverUrl);
    const persistedStateServerUrl = endpointIdentity(
      data?.stateServerUrl ?? data?.settings?.serverUrl ?? this.settings.serverUrl
    );
    const sameEndpoint = persistedStateServerUrl === this.#stateServerUrl;
    if (this.settings.masterKey) this.settings.keyEndpoint ??= persistedStateServerUrl;
    this.#suspendedToken = data?.suspendedToken ?? null;
    if (!sameEndpoint && this.settings.accessToken) {
      this.#suspendedToken = { endpoint: persistedStateServerUrl, token: this.settings.accessToken };
      this.settings.accessToken = "";
    }
    this.#bindIdentity();
    if (sameEndpoint && workOwner === await this.#workFingerprint()) {
      if (this.settings.rewritePolicyRev !== undefined) this.#rewriteSourceKey = rewriteSourceKey;
      const work = this.settings.automaticWork;
      if (work === "cooldown") this.#cooldownRefused++;
      this.#eventOwed = work === "event";
      this.#auditOwed = work === "audit" || this.#eventOwed || this.#cooldownOwed;
    } else {
      this.#finishPolicyRewrite();
      delete this.settings.firstPassPending;
    }
    delete this.settings.automaticWork;
    this.#dropPendingConsent();
    this.#state = sameEndpoint ? (data?.state ?? null) : null;
    // A hand-edited `data.json` can point this device at a different vault between loads.
    // Dropping the cached head without dropping the consent leaves the flag alone to
    // suppress the gate, so the first pass against a stranger's files happens unwarned.
    if (!sameEndpoint) {
      this.settings.carriedPolicy = sharedFingerprint(this.settings);
      this.settings.firstSyncAcknowledged = false;
    }
    this.#log = data?.log ?? [];
    this.#lastSuccessAt = data?.lastSuccessAt;
    this.#lastFailureAt = data?.lastFailureAt;
    this.#sharedSettings = sameEndpoint ? (data?.sharedSettings ?? null) : null;
    this.#lastConflicts = sameEndpoint ? (data?.lastConflicts ?? []) : [];
    this.#pendingEncryptionTransition = sameEndpoint ? (data?.pendingEncryptionTransition ?? null) : null;

    // Before any automatic trigger exists: a pass that never settled last time is counted, and
    // the third in a row holds them all for a cooldown.
    await this.#loadDiagnostics();

    // Obsidian hides the status bar on mobile, so the ribbon is the always-present affordance a
    // phone has: it both starts a sync and carries the status in its tooltip. `mobileStatusBar`
    // can un-hide the bar itself, which is what makes silencing notices survivable there.
    this.#ribbon = this.addRibbonIcon("refresh-cw", "R2DO Sync: sync now", () => void this.syncNow());
    if (Platform.isMobile) this.app.workspace.onLayoutReady(() => refreshPinnedRibbonItem(this.app));
    this.#statusBar = this.addStatusBarItem();
    this.#statusBar.onClickEvent(() => void this.syncNow());
    this.#renderStatus();
    // Keeps the relative time honest without a sync having to happen.
    this.registerInterval(window.setInterval(() => this.#renderStatus(), STATUS_REFRESH_MS));

    this.#settingTab = new LogSyncSettingTab(this.app, this);
    this.addSettingTab(this.#settingTab);

    this.addCommand({
      // No `hotkeys:` here on purpose — see hotkeys.ts. The settings tab offers a binding.
      id: SYNC_COMMAND,
      name: "Sync now",
      callback: () => void this.syncNow(),
    });
    this.addCommand({
      id: "sync-preview",
      name: "Preview sync (dry run)",
      callback: () => void this.previewSync(),
    });
    this.addCommand({
      id: "sync-history",
      name: "Browse snapshot history",
      callback: () => void this.openHistory(),
    });
    this.addCommand({
      id: "sync-export-log",
      name: "Export sync log to a note",
      callback: () => void this.exportLog(),
    });
    this.addCommand({
      id: "sync-review-conflicts",
      name: "Review and resolve conflicts",
      callback: () => {
        if (this.#lastConflicts.length === 0) {
          new Notice("R2DO Sync: no conflicts recorded");
          return;
        }
        void this.openConflictReview();
      },
    });
    this.addCommand({
      id: "sync-resume-automatic",
      name: RESUME_AUTOMATIC_LABEL,
      checkCallback: (checking) => {
        if (!this.automaticSyncPaused) return false;
        if (!checking) void this.resumeAutomaticSync();
        return true;
      },
    });
    this.addCommand({
      id: "sync-reset",
      name: "Clear halted state and retry",
      callback: () => {
        this.#engine?.reset();
        new Notice("R2DO Sync: halt cleared, retrying");
        void this.syncNow();
      },
    });
    this.addCommand({
      // The id outlives the label on purpose: renaming it would silently drop any hotkey a
      // user has already bound to this command.
      id: "sync-setup-qr",
      name: "Set up another device",
      callback: () => new DeviceSetupModal(this.app, this).open(),
    });
    this.addCommand({
      id: "sync-apply-setup-link",
      name: "Apply a setup link (paste)",
      callback: () => new PasteSetupModal(this.app, this).open(),
    });
    this.addCommand({
      id: "rename-large-markdown",
      name: LARGE_MD_BUTTON,
      callback: () => void this.renameLargeMarkdownNow(),
    });

    // The phone's own camera app opens this URI, so no scanner ships in the plugin.
    this.registerObsidianProtocolHandler(SETUP_ACTION, (params) => {
      try {
        const payload = decodeSetupPayload(params.d);
        new ApplySetupModal(this.app, this, payload).open();
      } catch (e) {
        new Notice(`R2DO Sync setup link rejected: ${message(e)}`, 10_000);
      }
    });

    await this.rebuild();
    const ranManually = this.#pendingEncryptionTransition !== null && await this.#recoverEncryption(false);

    // A migration may have landed just before shutdown, before its deferred PUT.
    if (this.settings.rewritePolicyRev !== undefined) this.#schedulePushSharedSettings();

    const onChange = (file: TAbstractFile) => {
      this.#scheduleChanged([file.path], file instanceof TFolder);
      this.#noteLargeMarkdown(file);
    };
    this.registerEvent(this.app.vault.on("create", onChange));
    this.registerEvent(this.app.vault.on("modify", onChange));
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.#forgetReplacement(file.path);
        this.#scheduleChanged([file.path], file instanceof TFolder);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        // One of our own oversized-Markdown renames: `#journalRename` has already journaled
        // it and decided whether it may schedule a pass.
        if (this.#ownRenames.get(file.path) === oldPath) {
          this.#ownRenames.delete(file.path);
          return;
        }
        this.#forgetReplacement(oldPath);
        this.#scheduleChanged([oldPath, file.path], file instanceof TFolder);
        this.#noteLargeMarkdown(file);
      })
    );

    this.#restartAutoSyncTimer();

    // One callback for the gate and the startup pass, in that order: the pass is the first
    // automatic work the gate admits. `syncOnStartup` is read here, at layout-ready, so the
    // user's choice is the one in force when the pass would start.
    this.app.workspace.onLayoutReady(() => {
      this.#layoutReady = true;
      if (this.#auditOwed) {
        // Not scheduled, only owed: with "Sync on startup" off nothing may start here, and
        // with it on the startup pass below is already a full audit and pays this.
        this.#engine?.markDirty([], { fullScan: true });
      }
      // The load's one oversized-Markdown sweep. Queued before the startup pass, so it holds
      // the lane first; it schedules nothing, so "Sync on startup" off stays off.
      this.#requestLargeMarkdownDrain();
      if (this.settings.syncOnStartup && !ranManually) void this.#autoSync();
      else this.#resumeWork();
    });

    // Deferred to layout-ready: the status bar and the mobile nav bar are both Obsidian's own
    // chrome, and neither is in the DOM while `onload` runs.
    if (Platform.isMobile && this.settings.mobileStatusBar) {
      this.app.workspace.onLayoutReady(() => {
        const failure = this.applyMobileStatusBar();
        // Deliberately NOT routed through the notice policy, and the only message here that is
        // not. Every other exemption is about a click deserving an answer; this one is about
        // the exemption's own premise: someone who silenced notices did it because the status
        // bar was carrying the state. If the bar could not be shown, that trade has silently
        // stopped holding, and a `console.error` nobody opens is how a device ends up with no
        // notices AND no status bar reporting a failing sync.
        if (failure !== null) new Notice(failure, 0);
      });
    }

    // A phone rarely cold-starts Obsidian — the OS suspends and RESUMES it, so
    // `onLayoutReady` never re-fires and the interval timer slept the whole time.
    // Becoming visible again is mobile's equivalent of startup, which is why `syncOnStartup`
    // still governs it and `resumeSyncMinutes` only narrows it further.
    //
    // The event is far noisier than "the user came back to the app": it also fires for screen
    // lock and unlock, the notification shade, split-screen, and any OS sheet. So the gap is
    // the whole guard, and it has its OWN setting rather than borrowing `intervalMinutes` —
    // sharing them meant a shorter sync interval silently made every screen unlock a sync,
    // which is not something the interval's name suggests.
    if (Platform.isMobile) {
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.visibilityState !== "visible") return;
        // iOS suspends timers, so the owed pass may have missed its deadline while hidden.
        // It answers a request already made, so the resume settings below do not gate it.
        if (this.#cooldownOwed && !this.recoveryPaused) {
          void this.#runOwedPass();
          return;
        }
        if (!this.settings.syncOnStartup) return;
        const gapMinutes = this.settings.resumeSyncMinutes;
        if (gapMinutes <= 0) return; // 0 is off, and is the only way to reach zero gap
        const lastPassAt = Math.max(this.#lastSuccessAt ?? 0, this.#lastFailureAt ?? 0);
        if (Date.now() - lastPassAt < gapMinutes * 60_000) return;
        void this.#autoSync();
      });
    }
  }

  /** A vault event: journal it, and schedule an automatic pass if one is allowed. */
  #scheduleChanged(paths: readonly string[], fullScan: boolean): void {
    // While a decision is pending, an automatic pass would re-run the whole plan and
    // silently re-park it. Manual syncs still work — that is how the user answers.
    if (this.#phase === "decision" || this.#unloaded) return;
    this.#journalVersion++;
    if (!this.#layoutReady) {
      this.#oweAudit();
      return;
    }
    this.#engine?.markDirty(paths, { fullScan });
    if (this.automaticSyncPaused) {
      this.#oweAfterCooldown();
      return;
    }
    // File events are automatic work too. Keep the journal, but never let an edit
    // publish a fresh device's files before the same consent startup/timer sync needs.
    if (this.#needsConsent()) return;
    if (!this.#eventOwed) {
      this.#eventOwed = true;
      this.#rememberWork();
    }
    this.#scheduler?.notifyChange();
  }

  /**
   * Rebuilds the periodic-sync timer when its interval changes.
   *
   * The timer used to be registered once during `onload`, so a new interval only took effect
   * after restarting Obsidian — a settings change that does nothing until the app is restarted
   * is indistinguishable from one that did not save. Rebuilt only on an actual change, so the
   * unrelated saves that `saveSettings` performs do not keep resetting the countdown.
   */
  #restartAutoSyncTimer(): void {
    if (this.settings.intervalMinutes === this.#autoSyncMinutes) return;
    if (this.#autoSyncTimer !== null) {
      window.clearInterval(this.#autoSyncTimer);
      this.#autoSyncTimer = null;
    }
    this.#autoSyncMinutes = this.settings.intervalMinutes;
    if (this.#autoSyncMinutes <= 0) return;
    this.#autoSyncTimer = window.setInterval(
      () => void this.#autoSync(),
      this.#autoSyncMinutes * 60_000
    );
    // Registered as well as tracked: `onunload` clears the current one, and this is the
    // platform's own guarantee that no timer of ours outlives the plugin.
    this.registerInterval(this.#autoSyncTimer);
  }

  /**
   * A pass nobody asked for: a timer or startup. Never raises a modal, because there may be
   * no one at the keyboard to answer it — a pending decision surfaces in the status bar and
   * a notice instead, and waits for a manual sync.
   */
  async #autoSync(): Promise<void> {
    // The periodic timer and the mobile resume are registered during `onload`, so they can
    // fire before layout-ready too; the startup pass above is what runs once it arrives.
    if (!this.#layoutReady || this.#pendingEncryptionTransition) return;
    // Startup, timer and resume all arrive here; a recovery cooldown answers all of them.
    if (this.automaticSyncPaused) {
      this.#oweAfterCooldown();
      return;
    }
    if (!this.#scheduler || this.#phase === "decision") return;
    // The first-sync gate needs an answer, and an unattended pass has nobody to give one.
    if (this.#needsConsent() || this.settings.firstPassPending) return;
    const identity = this.#identity;
    try {
      await this.#syncSharedSettings();
    } catch (e) {
      if (identity !== this.#identity) return;
      // No one is watching an unattended pass; a manual sync surfaces the same failure.
      console.error("R2DO Sync: shared settings check failed", e);
      if (!this.hasSyncedSnapshot) return;
    }
    if (identity !== this.#identity || !this.#scheduler || this.#needsConsent() || this.settings.firstPassPending) return;
    try {
      // Never downgraded: this path already returned above if the first-sync gate was still
      // owed an answer, so an unattended pass is by definition not a device's first one.
      await this.#scheduler.syncNow({ fullScan: true });
    } catch {
      // reported through onError
    }
  }

  /**
   * An automatic request was refused. If a recovery cooldown is what refused it, one
   * full-audit pass is owed at the cooldown's end, and the timer for it is armed. A logging
   * failure owes nothing here: it lasts until Resume, which is a decision, not a deadline.
   * Nothing refused means nothing owed — expiry never invents a pass the settings would not.
   */
  #oweAfterCooldown(): void {
    if (!this.recoveryPaused) return;
    const first = !this.#cooldownOwed;
    this.#cooldownRefused++;
    if (first) this.#rememberWork();
    // Edits refused meanwhile are journaled, but startup and resume owe a whole-vault audit.
    this.#engine?.markDirty([], { fullScan: true });
    this.#armOwedPass();
  }

  /**
   * (Re)arms the one-shot timer for an owed pass: at the cooldown's deadline while it lasts,
   * otherwise on the next tick — a macrotask, so a pass that just completed has left the
   * scheduler and the owed pass is a pass of its own rather than coalesced into that one.
   */
  #armOwedPass(): void {
    if (this.#unloaded || !this.#cooldownOwed) return;
    if (this.#cooldownTimer !== null) window.clearTimeout(this.#cooldownTimer);
    this.#cooldownTimer = window.setTimeout(() => {
      this.#cooldownTimer = null;
      void this.#runOwedPass();
    }, this.#diagnostics?.cooldownRemainingMs ?? 0);
  }

  /**
   * Asks for the pass a cooldown owes, once nothing holds automatic sync: at the deadline, on
   * mobile resume, after Resume, after a pass that left later refusals unanswered, or after a
   * rebuild. Through `#autoSync`, so layout-ready, consent and the scheduler still gate it.
   * Asking discharges nothing: only a completed pass that started after the refusals does.
   * A clock stepped back mid-wait re-arms for the remainder; a rebuild in progress (no
   * scheduler) keeps the debt for `#finishRebuild` to ask again.
   */
  async #runOwedPass(): Promise<void> {
    if (!this.#cooldownOwed || this.#unloaded) return;
    if (this.recoveryPaused) {
      this.#armOwedPass();
      return;
    }
    if (this.#scheduler === null) return;
    this.#renderStatus();
    await this.#autoSync();
  }

  onunload(): void {
    this.#unloaded = true;
    this.#identity++;
    if (this.#settingsPushTimer !== null) window.clearTimeout(this.#settingsPushTimer);
    if (this.#cooldownTimer !== null) window.clearTimeout(this.#cooldownTimer);
    if (this.#autoSyncTimer !== null) window.clearInterval(this.#autoSyncTimer);
    // Obsidian's own layout, put back as it was. A disabled plugin that leaves the status bar
    // forced open has broken the app rather than merely stopped working.
    this.#mobileStatusBar?.disable();
    this.#mobileStatusBar = null;
    // Not a clear: a pass still running keeps its marker on disk, so the next load counts it.
    // Retiring only stops this instance from writing over what the next instance reads.
    this.#diagnostics?.retire();
    this.#retireScheduler();
  }

  /** Automatic sync is held: cooling down after repeated interruptions, or recovery logging failed. */
  get automaticSyncPaused(): boolean {
    return this.#diagnostics?.blocksAutomatic ?? false;
  }

  /**
   * Waiting out a cooldown because several passes in a row never settled (not merely because
   * logging failed). False again once the cooldown's deadline passes.
   */
  get recoveryPaused(): boolean {
    return this.#diagnostics?.coolingDown ?? false;
  }

  /**
   * Reads the recovery record in this plugin's own folder. `manifest.dir` when Obsidian gives
   * it; otherwise the folder it would be, from the vault's config directory and the plugin id.
   */
  async #loadDiagnostics(): Promise<void> {
    const dir =
      this.manifest?.dir ?? `${configDirOf(this.app)}/plugins/${this.manifest?.id ?? "cloudflare-rdo-sync"}`;
    const adapter = (this.app.vault as Partial<Vault> | undefined)?.adapter as
      | DiagnosticStorage
      | undefined;
    const storage: DiagnosticStorage = {
      stat: (path) => {
        if (adapter === undefined) throw new Error("vault adapter unavailable");
        return adapter.stat(path);
      },
      read: (path) => {
        if (adapter === undefined) throw new Error("vault adapter unavailable");
        return adapter.read(path);
      },
      readBinary: (path) => {
        if (adapter === undefined) throw new Error("vault adapter unavailable");
        return adapter.readBinary(path);
      },
      write: (path, data) => {
        if (adapter === undefined) throw new Error("vault adapter unavailable");
        return adapter.write(path, data);
      },
      writeBinary: (path, data) => {
        if (adapter === undefined) throw new Error("vault adapter unavailable");
        return adapter.writeBinary(path, data);
      },
    };
    this.#diagnostics = new SyncDiagnostics({
      storage,
      path: `${dir}/${DIAGNOSTIC_FILE}`,
      pluginVersion: this.manifest?.version ?? "unknown",
      platform: platformLabel(),
      onFailure: (failure, error) => {
        console.error(`R2DO Sync: recovery logging failed (${failure})`, error);
        new Notice(RECOVERY_LOG_FAILED_NOTICE, 0);
        this.#renderStatus();
      },
      // Once, when a cooldown starts: on load, or when a read failure is recovered later. A
      // reload inside the same cooldown says nothing again; the status bar carries it.
      onCooldown: (streak, waitMs) => {
        new Notice(recoveryCooldownNotice(streak, waitMs), 0);
        this.#renderStatus();
      },
    });
    await this.#diagnostics.load();
  }

  /**
   * An optional override, never required: ends a recovery cooldown (and resets the
   * interruption streak) or retries a failed recovery record. Persisted before automatic sync
   * is allowed again, so a resume that could not be written does not quietly come back at the
   * next load. Starts no pass of its own: only one a cooldown already owes for a refused
   * request; otherwise the next startup, timer or edit does. The pass after it is a full
   * audit, because edits while held may have fallen out of the journal.
   */
  async resumeAutomaticSync(): Promise<boolean> {
    const diagnostics = this.#diagnostics;
    if (diagnostics === null || !diagnostics.blocksAutomatic) return true;
    const resumed = await diagnostics.resume();
    if (resumed) this.#engine?.markDirty([], { fullScan: true });
    this.#renderStatus();
    // Ending a cooldown early ends it: a request it refused is answered now, not at the deadline.
    if (resumed) this.#resumeWork();
    return resumed;
  }

  /**
   * Brings the mobile status bar into line with the setting, and says so when it cannot.
   *
   * Returns the failure rather than throwing: an Obsidian version that moved the status bar
   * must not stop the plugin from loading, but it must not pass silently either — the whole
   * point of the override is that someone is relying on that bar to see failures.
   */
  applyMobileStatusBar(): string | null {
    const wanted = Platform.isMobile && this.settings.mobileStatusBar;
    if (!wanted) {
      this.#mobileStatusBar?.disable();
      this.#mobileStatusBar = null;
      return null;
    }
    if (this.#mobileStatusBar !== null) return null;
    const { port, failure } = domMobileChrome(document);
    if (port === null) {
      const reason = describeFailure(failure ?? "no-status-bar");
      console.error(`R2DO Sync: ${reason}`);
      return reason;
    }
    this.#mobileStatusBar = new MobileStatusBar(port);
    this.#mobileStatusBar.enable();
    this.#renderStatus();
    return null;
  }

  // --- shared settings document --------------------------------------------------------
  //
  // Vault-wide settings (the SharedSettings subset) live in one encrypted document on the
  // server; every device pulls it before a pass and publishes when its own copy changes.
  // Everything here runs OUTSIDE an engine pass on purpose: applying a doc goes through
  // saveSettings, which retires the scheduler — from inside a running pass that would
  // deadlock waiting on the very pass that called it.

  #settingsApi(): SyncApi | null {
    if (!this.settings.syncSettings) return null;
    if (!this.settings.serverUrl || !this.settings.accessToken) return null;
    if (encryptionReadiness(this.settings) !== "ready") return null;
    try {
      return new SyncApi({
        baseUrl: this.settings.serverUrl,
        token: this.settings.accessToken,
        http: this.#boundHttp(),
      });
    } catch {
      return null; // invalid URL — the engine rebuild already told the user
    }
  }

  get keyMismatch(): string | null {
    return this.#keyMismatch;
  }

  /** Keep timer PUTs and pull/apply/publish sequences ordered within one identity. */
  #syncSharedSettings(action: "pull" | "push" | "sync" = "sync"): Promise<void> {
    if (!this.settings.syncSettings) return Promise.resolve();
    const identity = this.#identity;
    const run = this.#settingsLane.then(async () => {
      this.#checkIdentity(identity);
      try {
        if (this.settings.rewritePolicyRev !== undefined) {
          // Compare-and-set only against a revision opened in the old mode. Pulling
          // that document under the new key would fail before reaching this PUT.
          await this.#pushSharedSettings(identity);
          return;
        }
        if (action !== "push") await this.#pullSharedSettings(identity);
        this.#checkIdentity(identity);
        if (action !== "pull") await this.#pushSharedSettings(identity);
      } catch (e) {
        this.#checkIdentity(identity);
        if (e instanceof WrongVaultKeyError) this.#keyMismatch = e.message;
        // A winning revision isn't permission to overwrite its unseen contents.
        if (!(e instanceof SettingsStaleError)) throw e;
        const previous = this.settings.rewritePolicyRev;
        await this.#pullSharedSettings(identity, e.rev);
        this.#checkIdentity(identity);
        // Retry once against the authenticated winner. A second race leaves
        // the updated revision and source key on disk for the next pass.
        if (previous !== undefined && (this.settings.rewritePolicyRev ?? 0) > previous) {
          await this.#pushSharedSettings(identity);
        }
      }
    });
    this.#settingsLane = run.catch(() => {});
    return run;
  }

  async #pullSharedSettings(identity: number, winningRev = 0): Promise<void> {
    const api = this.#settingsApi();
    if (api === null) return;
    // The endpoint this document came from, captured before any await can see the URL change.
    const endpoint = endpointIdentity(this.settings.serverUrl);
    const raw = await api.getSettingsDoc();
    this.#checkIdentity(identity);
    if (!this.settings.syncSettings) return;
    this.#policyAbsent = raw === null;
    if (raw === null) return;
    if (!isSettingsDoc(raw)) throw new Error("shared settings document is malformed");
    const rewrite = this.settings.rewritePolicyRev;
    if (rewrite !== undefined && (raw.rev === undefined || raw.rev <= rewrite || raw.rev < winningRev)) {
      throw new Error("shared settings document is malformed");
    }
    const rev: SettingsRev = { updatedAt: raw.updatedAt, device: raw.device, rev: raw.rev };
    const newer = this.#sharedSettings === null || isNewerRev(rev, this.#sharedSettings.rev);
    // A same-revision document still matters when it carries a salt this device lacks.
    if (!newer && !reconcileVaultSalt(this.settings.vaultSalt, raw.vaultSalt).changed) return;

    // A concurrent writer can still be using the pre-migration policy key.
    // A lost PUT reply, on the other hand, leaves a document in the target mode.
    const source = this.#rewriteSourceKey;
    const sourceCrypto = raw.v !== 1 && source ? await VaultCrypto.fromText(source) : null;
    const fromSource = raw.v === 1 ? source === "" : sourceCrypto?.keyId === raw.keyId;
    this.#checkIdentity(identity);
    const crypto = fromSource ? sourceCrypto : this.encryptionEnabled
      ? await VaultCrypto.fromText(this.settings.masterKey) : null;
    this.#checkIdentity(identity);
    // The format version, not the revision: a replay names whatever revision it likes.
    if (raw.v !== 3 && crypto !== null && this.settings.authenticatedSettingsEndpoint === endpoint) {
      if (!this.#warnedSettingsDowngrade) {
        this.#warnedSettingsDowngrade = true;
        const text =
          `ignored shared settings from "${raw.device}": this vault's settings are ` +
          `authenticated, and this document is the older v${raw.v} format, which anyone with ` +
          "the sync token can replay. Change a setting on an up-to-date device to republish them.";
        console.warn(`R2DO Sync: ${text}`);
        this.#say("problems", text, 15_000);
      }
      if (this.#sharedSettings === null) throw new Error("shared settings document is malformed");
      return;
    }

    const decoded = await this.#openSettingsDoc(raw, crypto);
    this.#checkIdentity(identity);
    if (!this.settings.syncSettings) return;
    if (raw.v !== 1) this.#keyMismatch = null;

    // Only now, once the document has opened: a v3 envelope's salt is inside its AAD, so a
    // substituted salt fails the decryption above. v2 binds nothing outside its ciphertext,
    // so its salt stays an unauthenticated claim — adopted after the key check and the
    // decryption because the server holds the salt write-once and refuses any other on
    // publish, and refused outright once the vault is known to publish v3.
    const salt = reconcileVaultSalt(this.settings.vaultSalt, raw.vaultSalt);
    if (!newer) {
      if (salt.changed) {
        this.#adoptVaultSalt(salt);
        await this.#persist();
      }
      return;
    }

    // The legacy wire shape represents "combine", including a switch back from "conflict".
    const plain = "firstSyncNotes" in decoded
      ? decoded : { ...decoded, firstSyncNotes: DEFAULT_SETTINGS.firstSyncNotes };
    // Every field is checked on a copy before any of them takes effect, so a document that
    // fails validation half-way can neither half-apply nor set the latch.
    applySharedSettings({ ...this.settings }, plain);
    if (raw.v === 3) {
      if (this.settings.authenticatedSettingsEndpoint !== endpoint) {
        this.settings.authenticatedSettingsEndpoint = endpoint;
        // On disk before the document's settings are, so no reload can accept a v2 after them.
        await this.#persist();
      }
    }
    this.#checkIdentity(identity);
    if (!this.settings.syncSettings) return;
    if (salt.changed) this.#adoptVaultSalt(salt);
    const changed = applySharedSettings(this.settings, plain) || salt.changed;
    delete this.settings.carriedPolicy;
    if (rewrite !== undefined) {
      if (fromSource) this.settings.rewritePolicyRev = raw.rev;
      else this.#finishPolicyRewrite();
    }
    this.#sharedSettings = { rev, fingerprint: sharedFingerprint(this.settings) };
    if (changed) {
      // Fingerprint already matches the doc, so the push scheduled by saveSettings no-ops.
      await this.saveSettings();
      this.#checkIdentity(identity);
      // A change made to this device by another one, which is what "changes" covers — the
      // same category as a pulled file, and for the same reason.
      this.#say("changes", `settings updated from "${rev.device}"`, 5000);
    } else {
      await this.#persist();
    }
  }

  /**
   * The document's shared fields, once its format matches this device's mode and, when
   * encrypted, its key id matches and its ciphertext opens. v3 also authenticates its envelope.
   */
  async #openSettingsDoc(raw: SettingsDoc, crypto: VaultCrypto | null): Promise<Record<string, unknown>> {
    if (raw.v === 1) {
      // Mixed mode also halts the vault sync itself; refusing here keeps the two aligned.
      if (crypto !== null) {
        throw new Error("shared settings are plaintext, but this vault is encrypted");
      }
      return raw.plain;
    }
    if (crypto === null) {
      throw new Error("shared settings are encrypted, but this device has no master key");
    }
    if (crypto.keyId !== raw.keyId) {
      throw new WrongVaultKeyError(
        "shared settings were written with a different master key than the one on this " +
          'device. On a working device use "Set up ' +
          'another device", then scan its QR or copy its setup link and apply that here; ' +
          "a typed server URL and access token do not carry the key."
      );
    }
    // v3 authenticates the revision and identity around the ciphertext; v2 does not, and
    // stays readable so an upgrade does not strand a vault's existing policy document.
    return await crypto.decryptSettingsJson<Record<string, unknown>>(
      raw.enc,
      raw.v === 3
        ? settingsAad({ v: 3, rev: raw.rev ?? 0, device: raw.device, keyId: raw.keyId, vaultSalt: raw.vaultSalt })
        : undefined
    );
  }

  #adoptVaultSalt(salt: SaltReconciliation): void {
    this.settings.vaultSalt = salt.salt;
    if (salt.replaced !== null) {
      // Only worth a word: a passphrase-derived key was derived with the old salt, so the
      // owner's written-down recovery pair no longer matches the vault.
      new Notice(
        "R2DO Sync adopted this vault's published salt in place of the one this device " +
          "generated. If you set this device's master key from a passphrase, re-derive it " +
          "using the vault salt now shown in settings.",
        15_000
      );
    }
  }

  #policyPublishable(): boolean {
    return this.#sharedSettings !== null ||
      (this.#policyAbsent && this.settings.carriedPolicy !== sharedFingerprint(this.settings));
  }

  async #pushSharedSettings(identity: number): Promise<void> {
    if (this.#migrationPaused(false)) return;
    const rewrite = this.settings.rewritePolicyRev;
    if (rewrite === undefined && !this.#policyPublishable()) return;
    const api = this.#settingsApi();
    if (api === null) return;
    // The endpoint this PUT goes to, captured before any await can see the URL change.
    const endpoint = endpointIdentity(this.settings.serverUrl);
    const fingerprint = sharedFingerprint(this.settings);
    if (rewrite === undefined && this.#sharedSettings?.fingerprint === fingerprint) return;

    const shared = { ...extractSharedSettings(this.settings) } as Record<string, unknown>;
    if (shared.firstSyncNotes === DEFAULT_SETTINGS.firstSyncNotes) delete shared.firstSyncNotes;
    const vaultSalt = this.settings.vaultSalt === "" ? {} : { vaultSalt: this.settings.vaultSalt };

    const nextRev = (rewrite ?? (this.#policyAbsent ? 0 : this.#sharedSettings?.rev.rev ?? 0)) + 1;
    const rev: SettingsRev = {
      updatedAt: Date.now(),
      device: this.settings.deviceName,
      rev: nextRev,
    };
    let doc: SettingsDoc;
    if (this.encryptionEnabled) {
      const crypto = await VaultCrypto.fromText(this.settings.masterKey);
      const envelope = {
        v: 3 as const,
        ...rev,
        ...vaultSalt,
        keyId: crypto.keyId,
      };
      doc = {
        ...envelope,
        enc: await crypto.encryptSettingsJson(
          shared,
          settingsAad({
            v: 3,
            rev: nextRev,
            device: envelope.device,
            keyId: envelope.keyId,
            vaultSalt: envelope.vaultSalt,
          })
        ),
      };
    } else {
      doc = { v: 1, ...rev, ...vaultSalt, plain: shared };
    }
    this.#checkIdentity(identity);
    if (!this.settings.syncSettings || this.#migrationPaused(false)) return;
    await api.putSettingsDoc(doc);
    this.#checkIdentity(identity);
    this.#policyAbsent = false;
    delete this.settings.carriedPolicy;
    this.#finishPolicyRewrite();
    this.#sharedSettings = { rev, fingerprint };
    if (doc.v === 3) this.settings.authenticatedSettingsEndpoint = endpoint;
    await this.#persist();
  }

  /**
   * Publish shortly after a settings edit. Debounced because text controls fire per
   * keystroke; failures surface as a notice — the next pass retries via the fingerprint.
   */
  #schedulePushSharedSettings(): void {
    if (this.#settingsApi() === null) return;
    const rewrite = this.settings.rewritePolicyRev;
    if (rewrite === undefined && !this.#policyPublishable()) return;
    const identity = this.#identity;
    if (rewrite === undefined && this.#sharedSettings?.fingerprint === sharedFingerprint(this.settings)) return;
    if (this.#settingsPushTimer !== null) window.clearTimeout(this.#settingsPushTimer);
    this.#settingsPushTimer = window.setTimeout(() => {
      if (identity !== this.#identity) return;
      this.#settingsPushTimer = null;
      this.#syncSharedSettings("push").catch((e) => {
        if (identity !== this.#identity) return;
        this.#sayUnwatched(
          "problems",
          `could not publish settings to other devices: ${message(e)}`,
          10_000
        );
      });
    }, 2000);
  }

  get encryptionEnabled(): boolean {
    return this.settings.encryptionMode === "encrypted";
  }

  get keyFromAnotherEndpoint(): boolean {
    return this.settings.keyEndpoint !== endpointIdentity(this.settings.serverUrl);
  }

  get hasSyncedSnapshot(): boolean {
    return this.#state?.lastSyncedHead != null;
  }

  /** Conversion and publication must agree, even if the file grows after the
   * rename. The Worker caps the stored body at 100 MiB including the GCM tag. */
  #publishableBytes(): number {
    return Math.min(Math.round(this.settings.maxBlobMB * 1024 * 1024),
      100 * 1024 * 1024 - (this.encryptionEnabled ? 16 : 0));
  }

  /** Rebuilds the engine/scheduler after a settings change. */
  async rebuild(): Promise<void> {
    const current = this.#currentCredentials();
    if (current.endpoint !== this.#credentials.endpoint || current.accessToken !== this.#credentials.accessToken) {
      await this.saveSettings();
      return;
    }
    this.#bindIdentity();
    const generation = this.#retireScheduler();
    await this.#finishRebuild(generation);
  }

  /** Invalidates callbacks immediately and adds any active pass to the replacement barrier. */
  #retireScheduler(): number {
    this.#dropPendingConsent();
    const generation = ++this.#generation;
    const retiring = this.#scheduler;
    this.#engine = null;
    this.#scheduler = null;
    if (retiring) {
      const previousDrain = this.#schedulerDrain;
      this.#schedulerDrain = Promise.all([previousDrain, retiring.stopAndWait()]).then(() => {});
    }
    return generation;
  }

  async #finishRebuild(generation: number): Promise<void> {
    await this.#schedulerDrain;
    if (generation !== this.#generation) return;

    if (isUnconfigured(this.settings)) {
      this.#phase = "unconfigured";
      this.#renderStatus();
      return;
    }

    let readiness = encryptionReadiness(this.settings);
    if (readiness === "key-required") {
      // Fresh hand configuration: create the key before any engine exists, persist it, and
      // keep sync blocked until the one-time backup gate is explicitly acknowledged.
      this.settings.masterKey = generateMasterKey();
      this.settings.keyEndpoint = this.#stateServerUrl;
      this.#bindIdentity();
      this.settings.masterKeyBackedUp = false;
      if (this.settings.vaultSalt === "") this.settings.vaultSalt = generateVaultSalt();
      await this.#persist();
      if (generation !== this.#generation) return;
      readiness = "backup-required";
    }
    if (readiness === "backup-required") {
      this.#phase = "backup-required";
      this.#renderStatus();
      this.#promptBackupKey();
      return;
    }
    if (readiness === "plaintext-key-conflict") {
      this.#phase = "halted";
      this.#renderStatus();
      new Notice("R2DO Sync disabled: plaintext mode still has a master key; finish or cancel the encryption change", 0);
      return;
    }

    let serverUrl: string;
    try {
      serverUrl = normalizeServerUrl(this.settings.serverUrl);
    } catch (e) {
      this.#phase = "halted";
      this.#renderStatus();
      new Notice(`R2DO Sync disabled: ${message(e)}`, 0);
      return;
    }

    // A bad key must never silently degrade into uploading plaintext, so refuse to run.
    let crypto: VaultCrypto | null = null;
    if (this.encryptionEnabled) {
      try {
        crypto = await VaultCrypto.fromText(this.settings.masterKey);
      } catch (e) {
        this.#phase = "halted";
        this.#renderStatus();
        new Notice(`R2DO Sync disabled: ${message(e)}`, 0);
        return;
      }
    }
    if (generation !== this.#generation) return;

    const diagnostics = this.#diagnostics;
    /** The pass this generation's engine is running, so its checkpoints land on its own marker. */
    let pass: PassToken | null = null;

    const store: StateStore = {
      load: async () => {
        if (generation !== this.#generation) throw new Error("sync configuration changed");
        return this.#state;
      },
      save: async (state) => {
        if (generation !== this.#generation) throw new Error("sync configuration changed");
        if (diagnostics !== null && pass !== null) await diagnostics.checkpoint(pass, "save");
        if (generation !== this.#generation) throw new Error("sync configuration changed");
        this.#state = state;
        if (state.lastSyncedHead && crypto && state.keyId === crypto.keyId) {
          this.settings.keyEndpoint = this.#stateServerUrl;
        }
        await this.#persist();
        if (generation !== this.#generation) throw new Error("sync configuration changed");
      },
    };

    const identity = this.#identity;
    this.#engine = new SyncEngine({
      vault: new BoundVault(this.app, this.settings.lanes, () => this.#checkIdentity(identity)),
      api: new SyncApi({
        baseUrl: serverUrl,
        token: this.settings.accessToken,
        http: this.#boundHttp(),
        lanes: this.settings.lanes,
      }),
      store,
      deviceName: this.settings.deviceName,
      excludes: parseGlobs(this.settings.excludes),
      onlyPaths: parseGlobs(this.settings.onlyPaths),
      mode: this.settings.syncMode,
      syncConfigDir: this.settings.syncConfigDir,
      // Not the literal `.obsidian`: a vault that renamed its config folder keeps this
      // plugin's `data.json` — access token and master key — somewhere else entirely.
      configDir: configDirOf(this.app),
      maxBlobBytes: this.#publishableBytes(),
      crypto,
      protectPercent: this.settings.protectPercent,
      conflictMode: this.settings.conflictMode,
      firstSyncNotes: this.settings.firstSyncNotes,
      lanes: this.settings.lanes,
      decideMassChange: async (s) => {
        if (generation !== this.#generation) return "cancel";
        const answer = await this.#decideMassChange(s);
        return generation === this.#generation ? answer : "cancel";
      },
      decideContinuity: async (s) => {
        if (generation !== this.#generation) return "stop";
        const answer = await this.#decideContinuity(s);
        return generation === this.#generation ? answer : "stop";
      },
      onProgress: ({ phase, done, total }) => {
        if (generation !== this.#generation) return;
        this.#progress = `${phase === "pull" ? "pulling" : "uploading"} ${done}/${total}`;
        this.#renderStatus();
      },
      onCheckpoint: async (phase) => {
        if (diagnostics !== null && pass !== null) await diagnostics.checkpoint(pass, phase);
      },
    });

    // The one seam every scheduled pass goes through — startup, timer, resume, file events,
    // manual, forced pushes and every retry — so each one is marked the same way, inside the
    // scheduler's serialisation. The marker is on disk before the engine does any work, and is
    // cleared only once the pass settles; a process killed in between leaves it for the next load.
    const engine = this.#engine;
    if (this.#auditOwed || this.#eventOwed || this.#cooldownOwed) {
      engine.markDirty([], { fullScan: true });
    }
    // This boundary is crossed again on every retry, including one already
    // waiting in backoff when a migration records its intent.
    const checkTransition = (opts?: SyncPassOptions) => {
      if (this.#migrationPaused(isManualSync(opts))) throw new AutomaticSyncBlockedError();
    };
    const marked = {
      sync: async (opts?: SyncPassOptions): Promise<SyncResult> => {
        checkTransition(opts);
        // A manual pass runs through a cooldown, and settling ends it (`finishPass`).
        if (diagnostics?.blocksAutomatic && !isManualSync(opts)) {
          throw new AutomaticSyncBlockedError("automatic sync is paused");
        }
        await this.#localMaintenance;
        if (generation !== this.#generation) throw new Error("sync configuration changed");
        if (!isManualSync(opts) && this.#needsConsent()) throw new AutomaticSyncBlockedError();
        // An automatic request can wait behind pre-existing maintenance while a manual pass
        // recovers an unread record into a cooldown. Check again at the engine boundary.
        if (diagnostics?.blocksAutomatic && !isManualSync(opts)) {
          throw new AutomaticSyncBlockedError("automatic sync is paused");
        }
        const token = await diagnostics?.beginPass() ?? null;
        pass = token;
        try {
          // A forced publish ships what the user previewed, so it is not changed underneath.
          if (opts?.keepLocal !== true && opts?.reroot === undefined) {
            await this.#largeMarkdownInPass(generation);
          }
          // The engine takes its journal as it starts: refusals up to here are in this pass.
          const covers = this.#cooldownRefused;
          const version = this.#journalVersion;
          checkTransition(opts);
          const result = await engine.sync(opts);
          await this.#largeMarkdownInPass(generation, result);
          if (token !== null) await diagnostics?.finishPass(token, { result });
          if (generation !== this.#generation) return result;
          if (result.status === "committed" || result.status === "pulled" || result.status === "unchanged") {
            this.#cooldownPaid = Math.max(this.#cooldownPaid, covers);
            if (version === this.#journalVersion) {
              this.#eventOwed = false;
              this.#auditOwed = false;
            }
          }
          // Refused after this pass took its journal: owed a pass of its own, now that the
          // cooldown this one settled has ended, not at the old deadline.
          if (this.#cooldownRefused > covers) this.#armOwedPass();
          return result;
        } catch (error) {
          if (token !== null) await diagnostics?.finishPass(token, { error });
          throw error;
        } finally {
          if (pass === token) pass = null;
        }
      },
    };

    this.#scheduler = new SyncScheduler({
      engine: marked,
      // A released device may have acknowledged without ever completing a pass.
      // Its file events must learn the shared policy too, outside the scheduler lane.
      onDebounced: () => {
        if (generation !== this.#generation) return true;
        if (this.hasSyncedSnapshot || !this.settings.syncSettings) return false;
        void this.#autoSync();
        return true;
      },
      debounceMs: Math.max(500, this.settings.debounceSeconds * 1000),
      retryDelaysMs: RETRY_DELAYS_MS.slice(0, this.settings.retryAttempts),
      onResult: (r) => {
        if (generation === this.#generation) void this.#report(r);
      },
      onError: (e) => {
        if (e instanceof AutomaticSyncBlockedError) {
          if (generation === this.#generation) this.#oweAfterCooldown();
          this.#renderStatus();
          return;
        }
        if (generation === this.#generation) void this.#reportError(e);
      },
    });
    // The engine is built either way: answering the first-sync gate needs a manual sync, and
    // that runs through this scheduler. The status has to say so, or a device that is not
    // syncing at all looks identical to one that is up to date.
    this.#phase = this.#needsConsent() ? "first-sync" : "idle";
    this.#renderStatus();
    // Work that a retired scheduler dropped, or that a settings change just switched on.
    this.#requestLargeMarkdownDrain();
    this.#resumeWork();
  }

  /**
   * Asked by the engine before a pull that would destroy an unusual share of the vault.
   * Only a sync the user is watching may raise a modal; an unattended pass returns "cancel"
   * so the decision waits for someone who can make it.
   */
  async #decideMassChange(summary: MassChangeSummary): Promise<MassChangeDecision> {
    if (this.#interactive === 0) return "cancel";
    return await new Promise<MassChangeDecision>((resolve) => {
      new MassChangeModal(this.app, summary, resolve).open();
    });
  }

  /**
   * Asked by the engine when it cannot trace the remote head back to the snapshot this device
   * last absorbed. Same rule as the mass-change guard, and for a stronger reason: a background
   * timer cannot judge whether the server's history is still the one it was syncing with.
   */
  async #decideContinuity(summary: ContinuitySummary): Promise<ContinuityDecision> {
    if (this.#interactive === 0) return "stop";
    return await new Promise<ContinuityDecision>((resolve) => {
      new ContinuityModal(this.app, summary, resolve).open();
    });
  }

  #dropPendingConsent(): void {
    if (this.settings.firstPassPending === true) this.settings.firstSyncAcknowledged = false;
    delete this.settings.firstPassPending;
  }

  #needsConsent(): boolean {
    return needsFirstSyncConsent({
      acknowledged: this.settings.firstSyncAcknowledged,
      hasSyncedSnapshot: this.hasSyncedSnapshot,
    });
  }

  #consentPolicy(): string {
    const s = this.settings;
    return JSON.stringify([s.syncSettings, s.syncMode, s.conflictMode, s.firstSyncNotes, s.excludes, s.onlyPaths,
      s.syncConfigDir, s.maxBlobMB, s.protectPercent, s.largeMarkdownAsText]);
  }

  /** Adopt policy before describing a first pass. A changed answer starts over. */
  async #confirmFirstSync({ mayPullOnly = false } = {}): Promise<FirstSyncConsent> {
    const identity = this.#identity;
    const stop = { proceed: false, pullOnly: false };
    if (!this.#needsConsent()) {
      if (!this.settings.firstSyncAcknowledged) await this.#acknowledge(identity);
      this.#checkIdentity(identity);
      if (mayPullOnly || !this.hasSyncedSnapshot) {
        try {
          await this.#syncSharedSettings();
        } catch (e) {
          this.#checkIdentity(identity);
          this.#say("problems", `shared settings check failed: ${message(e)}`, 10_000);
          if (!this.hasSyncedSnapshot) return stop;
        }
      }
      return { proceed: identity === this.#identity && !this.#needsConsent(), pullOnly: false };
    }
    if (this.#interactive === 0 || this.#firstSyncModalOpen) {
      new Notice(
        "R2DO Sync has not started yet: the first sync needs a confirmation. Open settings " +
          "or sync manually to answer it.",
        10_000
      );
      return { proceed: false, pullOnly: false };
    }
    this.#firstSyncModalOpen = true;
    try {
      await this.#syncSharedSettings("pull");
      while (identity === this.#identity && this.#engine !== null) {
        const policy = this.#consentPolicy();
        const pullOnly = mayPullOnly && this.settings.syncMode === "two-way" &&
          await this.#engine.isEffectivelyEmpty();
        if (identity !== this.#identity || policy !== this.#consentPolicy()) continue;
        const held = new ConnectionHold(this);
        const accepted = await new Promise<boolean>((resolve) => {
          new ConfirmModal(this.app, {
            title: pullOnly ? "Download the vault to this device?" : "Back up this vault before the first sync",
            body: pullOnly
              ? emptyVaultConsentBody(this.settings.encryptionMode, serverOrigin(this.settings.serverUrl), this.settings)
              : firstSyncConsentBody(
                  this.settings.encryptionMode,
                  serverOrigin(this.settings.serverUrl),
                  { ...this.settings, hasSetupBase: this.#state?.setupBase !== undefined }
                ),
            confirmText: pullOnly ? "Download the vault" : "I have a backup — sync",
            cancelText: "Not yet",
            onConfirm: () => resolve(true),
            onCancel: () => resolve(false),
          }).open();
        });
        // A refusal for a vault that is gone needs no word; an approval that did nothing does.
        if (accepted ? !held.check() : held.stale) return stop;
        if (!accepted) {
          new Notice("R2DO Sync did not sync. It will ask again the next time you sync.", 8000);
          return stop;
        }
        await this.#syncSharedSettings();
        if (identity !== this.#identity || policy !== this.#consentPolicy()) continue;
        const acceptedScope = await this.#acknowledge(identity, pullOnly);
        if (acceptedScope && policy === this.#consentPolicy()) return { proceed: true, pullOnly };
        this.#dropPendingConsent();
        await this.#persist();
      }
      return stop;
    } finally {
      if (identity === this.#identity) this.#firstSyncModalOpen = false;
    }
  }

  async #acknowledge(identity: number, downloadOnly = false): Promise<boolean> {
    // Keep automatic entry points closed until the save has succeeded.
    await this.#persist(true);
    this.#checkIdentity(identity);
    // The download answer covered an empty vault. Check after both the policy
    // read and the save, while the live consent gate is still closed.
    if (downloadOnly) {
      const empty = await this.#engine?.isEffectivelyEmpty();
      this.#checkIdentity(identity);
      if (!empty) return false;
    }
    this.settings.firstSyncAcknowledged = true;
    if (!this.hasSyncedSnapshot) this.settings.firstPassPending = true;
    return true;
  }

  #migrationPaused(manual: boolean): boolean {
    if (!this.#pendingEncryptionTransition && this.#phase !== "backup-required") return false;
    if (manual) new Notice("Syncing is paused until the encryption change is finished. Run \"Sync now\" to finish it.", 10_000);
    return true;
  }

  async #prepareFirstPass(mayPullOnly = false): Promise<FirstSyncConsent> {
    const identity = this.#identity;
    this.#interactive++;
    try {
      return await this.#confirmFirstSync({ mayPullOnly });
    } catch (error) {
      if (identity === this.#identity) {
        new Notice(this.#prefixed(`error: ${message(error)}`), 10_000);
      }
      return { proceed: false, pullOnly: false };
    } finally {
      if (identity === this.#identity) this.#interactive--;
    }
  }

  async syncNow(opts: { fromRewrite?: boolean } = {}): Promise<void> {
    if (this.#recovery || this.#pendingEncryptionTransition) {
      if (opts.fromRewrite || (!this.#recovery && this.#vaultRewrite !== null)) return;
      await this.#recoverEncryption(true);
      return;
    }
    if (this.#phase === "backup-required") {
      this.#promptBackupKey();
      return;
    }
    return this.#manualPass(opts);
  }

  /** Why there is no engine right now. Only one of the reasons is a missing address or token. */
  #notReady(): string {
    if (this.#unloaded) {
      return "R2DO Sync was updated or turned off, and this button still belongs to the old copy. Restart Obsidian.";
    }
    if (isUnconfigured(this.settings)) return "R2DO Sync: set the server URL and access token in settings first";
    if (this.#phase === "backup-required") return "R2DO Sync: confirm the backup of your key first. Run \"Sync now\" to do it.";
    if (this.#phase === "halted") return "R2DO Sync has stopped. Open its settings to see why.";
    return "R2DO Sync is still applying a change to its settings. Try again in a moment.";
  }

  async #manualPass(opts: { fromRewrite?: boolean }): Promise<void> {
    if (!this.#scheduler) {
      new Notice(this.#notReady());
      return;
    }
    // Same shape as the folder cleanup's guard, and for the same reason: a force pull,
    // restore-all or encryption migration is moving the whole vault right now and runs outside
    // the scheduler's lane, so a pass started here would plan against files that are already
    // changing. Said in the vault's own terms — the alternative was internal state names on a
    // path a user reaches by pressing a button.
    // `fromRewrite` is the rewrite publishing its own result — force pull calls this from
    // *inside* `#withVaultRewrite` precisely to publish what it just wrote. Refusing that call
    // is worse than the race the guard exists for: the window says "Publishing the result…"
    // and nothing is published, leaving parked copies unshared until some unrelated later
    // sync. Only a pass nobody asked for during a rewrite is refused.
    if (this.#vaultRewrite !== null && opts.fromRewrite !== true) {
      new Notice(
        "R2DO Sync: this vault is being rewritten. Wait for that to finish, then sync again.",
        10_000
      );
      return;
    }
    const identity = this.#identity;
    const consent = await this.#prepareFirstPass(true);
    if (!consent.proceed || identity !== this.#identity || !this.#scheduler || this.#needsConsent()) return;
    this.#interactive++;
    // Raised only once the consent gate is past — a "syncing…" toast behind a modal asking
    // whether to sync at all describes something that has not been agreed to yet. Held open
    // for the whole pass (duration 0) and taken down in the `finally`, so it cannot outlive
    // the work even if the pass throws.
    let started: Notice | null = null;
    const startedAt = Date.now();
    try {
      this.#phase = "syncing";
      this.#renderStatus();
      if (
        announceStart({
          enabled: this.settings.notifyOnStart,
          interactive: true,
          alwaysManual: this.settings.alwaysReportManualSync,
        })
      ) {
        started = new Notice(this.#prefixed("syncing…"), 0);
      }
      // `pullOnly` is set only for the first pass of a device with nothing of its own to
      // publish, and `firstSyncAcknowledged` is true by now, so it can never repeat.
      await this.#scheduler.syncNow(manualPass({ fullScan: true, pullOnly: consent.pullOnly }));
    } catch {
      // A failed download is not approval for a later two-way publication. Whole-pass
      // retries inside the scheduler still use the original options.
      if (identity === this.#identity) this.#dropPendingConsent();
    } finally {
      this.#dismissStartNotice(started, startedAt);
      if (identity === this.#identity) this.#interactive--;
    }
  }

  /**
   * Takes the "syncing…" notice down, but never sooner than it can be read.
   *
   * A pass on an up-to-date vault finishes in a few hundred milliseconds, and a notice raised
   * and hidden inside that window is a flicker nobody sees — which is indistinguishable from
   * the toast not working at all. Holding it for a moment costs nothing on a slow pass, where
   * it has already been on screen far longer than this.
   */
  #dismissStartNotice(notice: Notice | null, raisedAt: number): void {
    if (notice === null) return;
    const shownFor = Date.now() - raisedAt;
    if (shownFor >= MIN_START_NOTICE_MS) {
      notice.hide();
      return;
    }
    window.setTimeout(() => notice.hide(), MIN_START_NOTICE_MS - shownFor);
  }

  /** Shows what a sync would do, without doing any of it. */
  async previewSync(): Promise<void> {
    if (!this.#engine) {
      new Notice(this.#notReady());
      return;
    }
    const notice = new Notice("R2DO Sync: working out what a sync would do…", 0);
    try {
      const preview = await this.#engine.preview();
      new PreviewModal(this.app, preview).open();
    } catch (e) {
      new Notice(`R2DO Sync preview failed: ${message(e)}`, 10_000);
    } finally {
      notice.hide();
    }
  }

  // --- oversized Markdown ---------------------------------------------------------------
  //
  // Markdown over 1.5 MiB is renamed to `.txt` (`large-markdown.ts`). Every trigger — the
  // load's sweep, vault events, the passes' own slots and the button — goes through
  // `#convertLargeMarkdown`, and every one runs in the maintenance lane or inside a pass.

  /**
   * Whether conversion may run without being asked: switched on, and on a device that has
   * already synced. Before its first sync a device's files are still to be reconciled with
   * the vault's, and renaming them first would turn identical copies into a collision.
   */
  #largeMarkdownAutomatic(): boolean {
    return (
      !this.#unloaded &&
      !this.#pendingEncryptionTransition &&
      this.settings.largeMarkdownAsText &&
      !isUnconfigured(this.settings) &&
      this.hasSyncedSnapshot
    );
  }

  /** A created, modified or renamed file. Before layout-ready the load's sweep covers it. */
  #noteLargeMarkdown(file: TAbstractFile): void {
    if (!this.#layoutReady || this.#unloaded || !this.settings.largeMarkdownAsText) return;
    if (file instanceof TFolder || !isMarkdownPath(file.path)) return;
    this.#largeMdPending.add(file.path);
    this.#requestLargeMarkdownDrain();
  }

  /** Queues one drain of whatever is owed. A burst of events shares the queued one. */
  #requestLargeMarkdownDrain(): void {
    if (this.#largeMdDrainQueued || this.#vaultRewrite !== null) return;
    if (!this.#largeMarkdownAutomatic()) return;
    if (this.#largeMdPending.size === 0 && !(this.#largeMdFullOwed && this.#layoutReady)) return;
    this.#largeMdDrainQueued = true;
    const changed = this.#configurationChanged();
    this.#runMaintenance(async () => {
      this.#largeMdDrainQueued = false;
      await this.#drainLargeMarkdown("idle", changed);
    }).catch((e: unknown) => {
      this.#largeMdDrainQueued = false;
      // A retired scheduler drops queued work. What it would have checked is still owed, and
      // the replacement's rebuild asks again.
      console.warn(`R2DO Sync: oversized Markdown check deferred: ${message(e)}`);
    });
  }

  /** The pass's own slot: `result` is absent before the engine runs and present after. */
  async #largeMarkdownInPass(generation: number, result?: SyncResult): Promise<void> {
    if (generation !== this.#generation) return;
    if (result !== undefined && this.settings.largeMarkdownAsText) {
      for (const change of result.pulledChanges) {
        if (change.action !== "delete" && isMarkdownPath(change.path)) {
          this.#largeMdPending.add(change.path);
        }
      }
      for (const copy of result.conflicts) {
        if (isMarkdownPath(copy)) this.#largeMdPending.add(copy);
      }
    }
    await this.#drainLargeMarkdown(
      result === undefined ? "pre" : "post",
      this.#configurationChanged(generation)
    );
  }

  /**
   * A stop condition for a run that began under this configuration. A settings change can
   * move the scope a run was planned against — a new exclude — so it stops rather than
   * carrying on under rules that no longer hold; `#finishRebuild` asks again under the new.
   */
  #configurationChanged(generation = this.#generation): () => string | null {
    return () => (generation === this.#generation ? null : "sync configuration changed");
  }

  /**
   * Converts what is owed: the pending paths, plus the whole vault once per load. Never
   * throws — it runs inside passes, and a rename problem must not fail or retry a sync.
   *
   * Only a run after a pass, or one started by a vault event, schedules a later pass for its
   * renames. The load's sweep does not, so "Sync on startup" off still means no startup pass;
   * a pre-pass run needs none, because the pass it precedes publishes it.
   */
  async #drainLargeMarkdown(
    phase: "pre" | "post" | "idle",
    stop: () => string | null
  ): Promise<void> {
    if (!this.#largeMarkdownAutomatic()) return;
    const identity = this.#identity;
    const owed = this.#largeMdPending.size > 0 || this.#largeMdFullOwed;
    if (this.#vaultRewrite !== null) {
      // Deferred, not dropped: the rewrite's end asks again.
      if (owed) console.warn("R2DO Sync: oversized Markdown check deferred during a vault rewrite");
      return;
    }
    const full = this.#largeMdFullOwed && this.#layoutReady;
    const paths = new Set(this.#largeMdPending);
    this.#largeMdPending.clear();
    if (full) this.#largeMdFullOwed = false;
    const inPass = phase !== "idle";
    try {
      if (full) for (const file of this.app.vault.getFiles()) paths.add(file.path);
      if (paths.size === 0) return;
      const schedule = phase === "post" || (phase === "idle" && !full);
      const outcome = await this.#convertLargeMarkdown(paths, schedule, stop);
      if (identity !== this.#identity) return;
      if (outcome.stopped !== null) {
        for (const path of outcome.notAttempted) this.#largeMdPending.add(path);
        console.warn(`R2DO Sync: oversized Markdown check paused: ${outcome.stopped}`);
      }
      this.#reportLargeMarkdownAuto(outcome, inPass);
    } catch (e) {
      if (identity !== this.#identity) return;
      for (const path of paths) this.#largeMdPending.add(path);
      if (full) this.#largeMdFullOwed = true;
      console.error("R2DO Sync: oversized Markdown check failed", e);
      const say = inPass ? this.#say.bind(this) : this.#sayUnwatched.bind(this);
      say("problems", `could not rename oversized Markdown: ${message(e)}`, 15_000);
    }
  }

  /** What an automatic run did, through the notice policy like any other unasked change. */
  #reportLargeMarkdownAuto(outcome: RenameOutcome, inPass: boolean): void {
    const say = inPass ? this.#say.bind(this) : this.#sayUnwatched.bind(this);
    if (outcome.renamed.length > 0) {
      say("changes", `renamed ${describeRenamed(outcome.renamed)}`, 10_000);
    }
    if (outcome.failed.length > 0) {
      // Only the refusals: a stop is a deferral, and the files it did not reach are still owed.
      const problems = describeProblems({ ...outcome, stopped: null });
      console.error(`R2DO Sync: could not rename oversized Markdown: ${problems}`);
      say("problems", `could not rename oversized Markdown: ${problems}`, 15_000);
    }
  }

  /**
   * The one conversion every trigger uses. Each rename is journaled for the engine as it
   * happens, so the next ordinary pass publishes a real move: old path gone, new path added.
   */
  async #convertLargeMarkdown(
    paths: Iterable<string>,
    schedule: boolean,
    stop: () => string | null
  ): Promise<RenameOutcome> {
    const identity = this.#identity;
    const outcome = await renameLargeMarkdown(
      paths,
      obsidianRenameFs(this.app, this.#ownRenames),
      {
        maxBlobBytes: this.#publishableBytes(),
        pullOnly: this.settings.syncMode === "pull-only",
        rules: {
          excludes: parseGlobs(this.settings.excludes),
          onlyPaths: parseGlobs(this.settings.onlyPaths),
          syncConfigDir: this.settings.syncConfigDir,
          configDir: configDirOf(this.app),
        },
        shouldStop: () => {
          if (this.#unloaded) return "the plugin was unloaded";
          if (this.#vaultRewrite !== null) return "the vault is being rewritten";
          return stop();
        },
        onRenamed: (from, to) => {
          if (identity === this.#identity) this.#journalRename(from, to, schedule);
        },
      }
    );
    // An earlier event may already have recorded the owed pass before this
    // batch. Save the pairs as well, without rewriting all state per file.
    if (identity === this.#identity && outcome.renamed.length && this.#state?.markdownRenames?.length) {
      this.#rememberWork();
    }
    return outcome;
  }

  /** A later file at the same destination is not our conversion. */
  #forgetReplacement(path: string): void {
    const state = this.#state;
    if (!state?.markdownRenames) return;
    const keep = state.markdownRenames.filter(pair => pair.to !== path && !pair.to.startsWith(path + "/"));
    if (keep.length === state.markdownRenames.length) return;
    state.markdownRenames = keep;
    this.#engine?.markDirty([], { fullScan: true, markdownRenames: keep });
    this.#rememberWork();
  }

  /** Journals one of our renames, and asks for a pass through the ordinary event gates. */
  #journalRename(from: string, to: string, schedule: boolean): void {
    const state = this.#state;
    const path = Object.entries(state?.aliases ?? {}).find(([, disk]) => disk === from)?.[0] ?? from;
    const original = state?.files[path];
    if (state && original) {
      const pending = (state.markdownRenames ?? []).filter(pair => pair.path !== path);
      state.markdownRenames = [...pending, { path, from, to, hash: original.h }];
    }
    this.#journalVersion++;
    this.#engine?.markDirty([from, to], { markdownRenames: state?.markdownRenames });
    if (schedule) this.#scheduleChanged([from, to], false);
    else this.#oweAudit();
  }

  /**
   * Runs maintenance serialized with sync passes: in the scheduler's lane when there is one,
   * otherwise in a local lane every later pass waits for. Queued work never waits for a
   * scheduler created after it, and a pass never waits for maintenance queued after it
   * started, so neither can end up waiting on the other.
   */
  #runMaintenance<T>(op: () => Promise<T>, hooks?: ExclusiveHooks): Promise<T> {
    if (this.#unloaded) return Promise.reject(new Error("the plugin was unloaded"));
    const local = this.#localMaintenance;
    const scheduler = this.#scheduler;
    if (scheduler !== null) {
      return scheduler.runExclusive(async () => {
        await local;
        return await op();
      }, hooks);
    }
    // A rebuild hides its scheduler before the old pass has drained; wait for that pass.
    const drain = this.#schedulerDrain;
    const run = local.then(async () => {
      await drain;
      if (this.#unloaded) throw new Error("the plugin was unloaded");
      hooks?.onStart?.();
      return await op();
    });
    this.#localMaintenance = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  /** Switches automatic conversion; switching it on owes the whole-vault sweep again. */
  async setLargeMarkdownAsText(on: boolean): Promise<void> {
    this.settings.largeMarkdownAsText = on;
    if (on) this.#largeMdFullOwed = true;
    await this.saveSettings();
  }

  /**
   * The button and command: renames every oversized Markdown file in scope now. Works with
   * the automatic setting off and on a device with no server, because it was asked for.
   */
  async renameLargeMarkdownNow(): Promise<void> {
    if (this.#vaultRewrite !== null) {
      new Notice(
        `${LARGE_MD_FAILED}this vault is being rewritten. Wait for that to finish, then try again.`,
        10_000
      );
      return;
    }
    const working = new Notice(LARGE_MD_WORKING, 0);
    let outcome: RenameOutcome;
    const changed = this.#configurationChanged();
    try {
      outcome = await this.#runMaintenance(async () => {
        const paths = this.app.vault.getFiles().map((file) => file.path);
        return await this.#convertLargeMarkdown(paths, true, changed);
      });
    } catch (e) {
      new Notice(`${LARGE_MD_FAILED}${message(e)}`, 0);
      return;
    } finally {
      working.hide();
    }
    const problems = outcome.failed.length > 0 || outcome.stopped !== null;
    if (outcome.renamed.length === 0 && !problems) {
      new Notice(LARGE_MD_NONE, 5_000);
      return;
    }
    if (outcome.renamed.length > 0) {
      new Notice(`${LARGE_MD_RENAMED}${describeRenamed(outcome.renamed)}`, 10_000);
    }
    if (problems) new Notice(`${LARGE_MD_FAILED}${describeProblems(outcome)}`, 0);
  }

  /**
   * Removes the directory skeletons a pulled tree move leaves behind.
   *
   * Sync is file-only, so a folder exists only as the parent of a file it holds. A pass now
   * prunes the folders its own deletions emptied, but anything stranded before that shipped —
   * or by a device that never ran the fix — has no deletion left to trigger it. This is the
   * standalone sweep for those, and the one place a folder is removed without a file having
   * just been deleted.
   *
   * Two boundaries, and they do different jobs. **Scope** decides what is offered:
   * `makeFolderScopeFilter` — this device's own glob settings, read as directories rather than
   * as files — so this cleans the part of the vault this device syncs and nothing else. A
   * folder under an exclude glob, inside `.git`, or inside the plugin's own directory was
   * never created by us and is not ours to tidy.
   * **Safety** is `removeFolderIfEmpty`'s fresh listing, unchanged: it is what keeps a folder
   * holding excluded or unscanned content standing, and it is re-checked per folder at removal
   * time. That is why the confirmed list is allowed to go stale while the dialog is open — a
   * folder that gained a file survives and is reported as kept, rather than being removed on
   * the strength of a listing taken minutes ago.
   */
  async removeEmptyFolders(): Promise<void> {
    // Checked before the scan, not just before the removal: a force pull or an encryption
    // rewrite is moving files right now, so any answer here would be about a vault that has
    // already changed — "nothing to remove" included. Its own wording rather than the stored
    // block sentence, because every one of those ends by telling the reader to resolve a
    // conflict, which is not what this button was doing.
    if (this.#vaultRewrite !== null) {
      new Notice(
        "R2DO Sync: this vault is being rewritten. Wait for that to finish, then look for " +
          "empty folders again.",
        10_000
      );
      return;
    }
    const identity = this.#identity;
    const vault = new ObsidianVault(this.app, this.settings.lanes);
    const inScope = makeFolderScopeFilter({
      excludes: parseGlobs(this.settings.excludes),
      onlyPaths: parseGlobs(this.settings.onlyPaths),
      syncConfigDir: this.settings.syncConfigDir,
      configDir: configDirOf(this.app),
    });

    // The scan is read-only, so it runs outside the exclusive lane: holding the lane across a
    // confirmation dialog would stall sync for as long as the window stays open, which is the
    // dead-button complaint again.
    const notice = new Notice("R2DO Sync: looking for empty folders…", 0);
    let found: string[];
    try {
      found = offerable(await vault.emptyFolders(), inScope);
    } catch (e) {
      if (this.#connectionStopped(identity)) return;
      new Notice(`R2DO Sync could not scan for empty folders: ${message(e)}`, 10_000);
      return;
    } finally {
      notice.hide();
    }

    if (this.#connectionStopped(identity)) return;
    if (found.length === 0) {
      new Notice("R2DO Sync: no empty folders to remove", 5_000);
      return;
    }

    new ConfirmModal(this.app, {
      title: `Remove ${found.length} empty folder${found.length === 1 ? "" : "s"}?`,
      body: [
        "These folders hold no file, in them or anywhere beneath them. Removing them changes " +
          "nothing that syncs — an empty folder is not part of a snapshot.",
        "Each one is checked again as it is removed, so anything that gains a file in the " +
          "meantime is left alone.",
      ],
      list: found,
      confirmText: "Remove them",
      cancelText: "Keep them",
      onConfirm: async () => {
        if (!this.#connectionStopped(identity)) await this.#removeFoldersOnDisk(found);
      },
    }).open();
  }

  /** Deepest first, sequentially: `a/b` only becomes removable once `a/b/c` is gone. */
  async #removeFoldersOnDisk(folders: readonly string[]): Promise<void> {
    const identity = this.#identity;
    const vault = new BoundVault(this.app, this.settings.lanes, () => this.#checkIdentity(identity));
    const removed: string[] = [];
    const kept: string[] = [];
    const failed: string[] = [];
    const removing = "R2DO Sync: removing empty folders…";
    const notice = new Notice(removing, 0);
    try {
      // The wait can be a whole sync pass plus its retry backoff. A status line that says
      // "removing" throughout is the same lie as a button that looks identical before and
      // after the press.
      await this.#exclusive(
        async () => {
          // Re-checked here, where the lane finally grants the work, and not only at entry.
          // A force pull, restore-all or encryption rewrite sets `#vaultRewrite` but runs
          // outside this lane, so it can begin while this waits — and the wait is the long
          // window, a whole sync pass plus its retry backoff. The flag is the only thing that
          // sees those; without this the removals would run straight into one.
          if (this.#vaultRewrite !== null) throw new Error(this.#vaultRewrite);
          for (const folder of folders) {
            this.#checkIdentity(identity);
            try {
              if (await vault.removeFolderIfEmpty(folder)) removed.push(folder);
              else kept.push(folder);
            } catch (e) {
              // One folder refusing to go is not a reason to abandon the rest, and a parent it
              // still occupies simply reports as kept. Every failure is named below.
              failed.push(`${folder} (${message(e)})`);
            }
          }
        },
        {
          onQueued: () => {
            notice.setMessage("R2DO Sync: waiting for the current sync to finish…");
          },
          onStart: () => {
            notice.setMessage(removing);
          },
        }
      );
    } catch (e) {
      if (this.#connectionStopped(identity)) return;
      // A rewrite is said in this action's own words: the stored block sentences all end by
      // telling the reader to resolve a conflict, and nobody who pressed this button is in one.
      new Notice(
        this.#vaultRewrite !== null
          ? "R2DO Sync: this vault is being rewritten, so nothing was removed"
          : `R2DO Sync could not remove empty folders: ${message(e)}`,
        10_000
      );
      return;
    } finally {
      notice.hide();
    }

    if (this.#connectionStopped(identity)) return;
    const parts = [`removed ${removed.length} empty folder${removed.length === 1 ? "" : "s"}`];
    // A folder can still be empty when the adapter lacks empty-only removal.
    if (kept.length > 0) {
      parts.push(`left ${kept.length} in place (no longer empty, or Obsidian cannot remove them safely)`);
    }
    if (failed.length > 0) parts.push(`could not remove ${failed.join(", ")}`);
    new Notice(`R2DO Sync: ${parts.join("; ")}`, failed.length > 0 ? 0 : 5_000);
  }

  async openHistory(): Promise<void> {
    if (!this.#engine) {
      new Notice(this.#notReady());
      return;
    }
    const identity = this.#identity;
    const engine = this.#engine;
    new HistoryModal(this.app, {
      listHistory: (limit, opts) => engine.listHistory(limit, opts),
      snapshotFiles: (id) => engine.snapshotFiles(id),
      inspectRestore: (id, path) => engine.inspectRestore(id, path),
      restoreFile: (id, path, opts) => engine.restoreFile(id, path, opts),
      restoreAll: async (id) => {
        this.#checkIdentity(identity);
        return await this.#withVaultRewrite(RESTORE_ALL_BLOCK, () => engine.restoreAll(id));
      },
      syncsPath: (path) => engine.syncsPath(path),
      restoreDestinationBlock: (path) => engine.restoreDestinationBlock(path),
      historyLimit: this.settings.historyLimit,
      granularity: this.settings.historyGranularity,
      // Remembered across openings, because the unit someone reads history in is a standing
      // preference. Kept device-local for the same reason the notice level is: "days on my
      // phone, every sync on my desktop" is ordinary, and a shared value cannot say it.
      // `#persist`, never `saveSettings`: this is device-local and saveSettings retires the
      // scheduler and schedules a shared-settings push, neither of which a dropdown warrants.
      rememberGranularity: (g) => {
        if (identity !== this.#identity) return;
        this.settings.historyGranularity = g;
        void this.#persist();
      },
      syncNow: async () => {
        if (identity === this.#identity) await this.syncNow();
      },
    }).open();
  }

  /**
   * Make the current remote snapshot win on this device. Both force actions report what they
   * would do *before* asking, because neither reconciles: each one deliberately discards a
   * side that ordinary sync would have preserved.
   */
  async forcePull(): Promise<void> {
    if (this.#migrationPaused(true)) return;
    if (!this.#scheduler) {
      new Notice(this.#notReady());
      return;
    }
    const identity = this.#identity;
    const consent = await this.#prepareFirstPass();
    if (this.#connectionStopped(identity) || !consent.proceed) return;
    const engine = this.#engine;
    if (!engine || !this.#scheduler || this.#needsConsent()) return;
    const summary = await this.#summarise(() => engine.forcePullSummary(), "pull the remote over this device");
    if (this.#connectionStopped(identity) || summary === null || engine !== this.#engine) return;

    new ConfirmModal(this.app, {
      title: "Pull the remote over this device?",
      body:
        `${summary.write} file(s) from snapshot ${shortSnapshot(summary.head)} will be written over this ` +
        `vault, and ${describePaths(summary.remove, "local file")} will be removed. ` +
        `${
          summary.park.length === 0
            ? "Nothing here has changes this vault never published."
            : `${describePaths(summary.park, "file")} changed here but never published — ` +
              "each is kept as a .conflict-… copy beside the remote version."
        } The snapshot this replaces stays in history.`,
      phrase: "PULL REMOTE",
      onConfirm: async () => {
        if (this.#connectionStopped(identity) || engine !== this.#engine || this.#migrationPaused(true)) return;
        const notice = new Notice("R2DO Sync: pulling the remote over this vault…", 0);
        this.#interactive++;
        try {
          // Held across the publish too: the whole sequence rewrites this vault, and a
          // conflict choice landing between the write and the commit would publish a state
          // neither the pull nor the user chose.
          await this.#withVaultRewrite(FORCE_PULL_BLOCK, async () => {
            // Pinned to the snapshot the confirmation described. A head published since was
            // never in the counts the operator agreed to, and this action overwrites files.
            const result = await engine.forcePull(summary.head);
            notice.hide();
            if (identity !== this.#identity) return;
            new Notice(
              `R2DO Sync: wrote ${result.written} file(s), removed ${result.removed}` +
                `${result.parked.length > 0 ? `, kept ${result.parked.length} local copy(s)` : ""}. ` +
                "Publishing the result…",
              8000
            );
            if (identity === this.#identity) await this.syncNow({ fromRewrite: true });
          });
        } catch (e) {
          notice.hide();
          if (identity === this.#identity) new Notice(`R2DO Sync could not pull the remote over this device: ${message(e)}`, 0);
        } finally {
          if (!this.#connectionStopped(identity)) this.#interactive--;
        }
      },
    }).open();
  }

  /** Publish this device's files as the next snapshot without merging what others added. */
  async forcePush(): Promise<void> {
    if (this.#migrationPaused(true)) return;
    if (!this.#scheduler) {
      new Notice(this.#notReady());
      return;
    }
    const identity = this.#identity;
    const consent = await this.#prepareFirstPass();
    if (this.#connectionStopped(identity) || !consent.proceed) return;
    const engine = this.#engine;
    const scheduler = this.#scheduler;
    if (!engine || !scheduler || this.#needsConsent()) return;
    const summary = await this.#summarise(() => engine.forcePushSummary(), "push this device over the remote");
    if (this.#connectionStopped(identity) || summary === null || engine !== this.#engine) return;

    new ConfirmModal(this.app, {
      title: "Push this device over the remote?",
      body:
        `${summary.files} file(s) from this device become the new snapshot, on top of ` +
        `${summary.head === null ? "an empty vault" : shortSnapshot(summary.head)}. ` +
          `${describePaths(summary.drop, "remote file")} ` +
        `will be left out of it${
          summary.drop.length > 0
            ? " — still restorable from Snapshot history, but gone from every device that pulls"
            : ""
        }. ${summary.carried} path(s) this device does not sync are carried unchanged. Local ` +
        "files are not touched.",
      phrase: "PUSH LOCAL",
      onConfirm: async () => {
        if (this.#connectionStopped(identity) || engine !== this.#engine || this.#migrationPaused(true)) return;
        this.#phase = "syncing";
        this.#renderStatus();
        // Unconditional, like the one `forcePull` raises and for the same reason: this is the
        // direct answer to a typed confirmation, not a report about the vault, and the levels
        // never govern those. It is also the slowest thing on the page — a whole vault is
        // re-read and uploaded — so a window that closes onto nothing reads as an action that
        // did not take.
        const notice = new Notice("R2DO Sync: publishing this device over the remote…", 0);
        this.#interactive++;
        try {
          // A full audit, like the preview that produced `summary`. Publishing one direction
          // over the other from an event journal would push a vault the operator never saw.
          await scheduler.syncNow(manualPass({ keepLocal: true, previewedHead: summary.head, fullScan: true }));
        } catch (e) {
          if (identity === this.#identity) await this.#reportUnlessReported(e);
        } finally {
          notice.hide();
          if (!this.#connectionStopped(identity)) this.#interactive--;
        }
      },
    }).open();
  }

  /**
   * Publishes this device's vault as a NEW ROOT snapshot, discarding all earlier history.
   *
   * This is the only action that makes remote content stop existing. Every other publish —
   * forced or not — commits a child of the current head, so the old versions stay in the
   * chain and stay restorable. Rerooting orphans the whole chain instead, and the server's
   * garbage collection deletes it, along with every blob nothing live references any more.
   *
   * The deletion is therefore NOT immediate, and the confirmation says so: until GC next
   * runs, the old snapshots are unreachable but still stored.
   */
  async rebuildHistory(): Promise<void> {
    if (this.#migrationPaused(true)) return;
    if (!this.#scheduler) {
      new Notice(this.#notReady());
      return;
    }
    const identity = this.#identity;
    const consent = await this.#prepareFirstPass();
    if (this.#connectionStopped(identity) || !consent.proceed) return;
    const engine = this.#engine;
    const scheduler = this.#scheduler;
    if (!engine || !scheduler || this.#needsConsent()) return;
    const summary = await this.#summarise(
      () => engine.rerootSummary(this.settings.historyLimit),
      "rebuild the remote history"
    );
    if (this.#connectionStopped(identity) || summary === null || engine !== this.#engine) return;
    if (summary.head === null) {
      new Notice("R2DO Sync: the remote has no snapshot yet, so there is no history to rebuild.");
      return;
    }

    const discarded = summary.discardedIsFloor
      ? `at least ${summary.discarded}`
      : `${summary.discarded}`;
    new ConfirmModal(this.app, {
      title: "Rebuild the remote history?",
      body: [
        `${summary.files} file(s) from this device become the only snapshot, replacing ` +
          `${shortSnapshot(summary.head)}. ${summary.carried} path(s) this device does not sync are carried ` +
          "unchanged. Local files are not touched.",
        `${discarded} earlier snapshot(s) are discarded. Every version of every file they ` +
          "hold — including anything you are trying to purge — stops being restorable, on " +
          "this device and on every other one. There is no undo, and no other action on this " +
          "page destroys history.",
        "The server frees the storage on a later daily collection, not immediately — and it " +
          "holds back anything uploaded in the past 24 hours, so content synced today can " +
          "take an extra day to go. Until then the old snapshots are unreachable but stored.",
      ],
      phrase: "REBUILD HISTORY",
      onConfirm: async () => {
        if (this.#connectionStopped(identity) || engine !== this.#engine || this.#migrationPaused(true)) return;
        this.#phase = "syncing";
        this.#renderStatus();
        // Same rule as the two forced directions: the answer to a typed confirmation is never
        // governed by the notice level. This one has the strongest claim of the three — it is
        // the only action on the page that destroys history, and it runs long.
        const notice = new Notice("R2DO Sync: rebuilding the remote's history…", 0);
        this.#interactive++;
        try {
          // Pinned to the head the confirmation just described. A snapshot published
          // since then has never been reviewed, and this is the one action that would
          // delete it rather than merge it.
          await scheduler.syncNow(manualPass({ reroot: { previewedHead: summary.head }, fullScan: true }));
        } catch (e) {
          if (identity === this.#identity) await this.#reportUnlessReported(e);
        } finally {
          notice.hide();
          if (!this.#connectionStopped(identity)) this.#interactive--;
        }
      },
    }).open();
  }

  #connectionStopped(identity: number): boolean {
    if (identity === this.#identity) return false;
    new Notice("R2DO Sync: the connection changed while this was running, so it stopped. Some files may already have changed.", 10_000);
    return true;
  }

  /**
   * Reports a failed forced action that nothing else has reported.
   *
   * An engine failure travels through the scheduler's `onError` and has already produced a
   * notice by the time it is rethrown here, so swallowing it was *almost* right. But a
   * scheduler retired while the confirmation window stood open — any settings save does that —
   * rejects before the engine ever runs, and that rejection reaches no handler at all: the
   * action then failed silently and left the status bar reading "syncing" for good.
   *
   * `#report`/`#reportError` both move the phase off "syncing", so a phase still stuck there
   * is exactly the case nothing handled.
   */
  async #reportUnlessReported(e: unknown): Promise<void> {
    if (this.#phase !== "syncing") return;
    await this.#reportError(e instanceof Error ? e : new Error(String(e)));
  }

  /** Runs a force-action preview behind a notice, turning a refusal into a plain message. */
  async #summarise<T>(run: () => Promise<T>, action: string): Promise<T | null> {
    const identity = this.#identity;
    const notice = new Notice(`R2DO Sync: working out what this would change…`, 0);
    try {
      return await run();
    } catch (e) {
      if (identity === this.#identity) new Notice(`R2DO Sync cannot ${action}: ${message(e)}`, 10_000);
      return null;
    } finally {
      notice.hide();
    }
  }

  async exportLog(): Promise<void> {
    const body = `${formatLogNote(this.#log, Date.now())}${NL}${this.#recoveryReport()}`;
    const name = `r2do-sync-report-${stamp(Date.now())}.md`;
    try {
      const folder = await this.#ensureLogFolder(name);
      const path = folder === "" ? name : `${folder}/${name}`;
      await this.app.vault.create(path, body);
      new Notice(`R2DO Sync: wrote ${path}`);
    } catch (e) {
      new Notice(`R2DO Sync could not write the report: ${message(e)}`, 10_000);
    }
  }

  /**
   * The recovery record as it stands in memory, appended to the exported report. Read from
   * memory rather than disk so it still exports when the record itself could not be read or
   * written — that failure is then part of what it reports.
   */
  #recoveryReport(): string {
    const diagnostics = this.#diagnostics;
    const report =
      diagnostics === null
        ? { unavailable: true }
        : { ...diagnostics.snapshot(), loggingFailure: diagnostics.failure };
    return [
      "## Sync recovery diagnostics",
      "",
      "```json",
      JSON.stringify(report, null, 2),
      "```",
      "",
    ].join(NL);
  }

  /**
   * The configured report folder, created if it does not exist yet. Returns "" for the
   * vault root. A path that exists but is a *file* is an error, not something to write
   * around — silently dumping the report elsewhere is how a user ends up believing they
   * have no logs.
   *
   * The folder is a *shared* setting, so another device — or anyone able to write the settings
   * document of a plaintext vault — chooses it. It is therefore checked here, at the moment it
   * becomes a path, and refused rather than repaired: a traversal, a configuration directory
   * (`.Obsidian/plugins` resolves to `.obsidian/plugins` on a case-insensitive disk) or any
   * other path this plugin would never sync gets no note at all.
   */
  async #ensureLogFolder(name: string): Promise<string> {
    const folder = this.settings.logNoteFolder.trim().replace(/^\/+|\/+$/g, "");
    if (folder === "") return "";
    const target = `${folder}/${name}`;
    const configDir = configDirOf(this.app);
    const reserved =
      alwaysSkip(target, configDir) ||
      isConfigPath(target, configDir) ||
      isConfigPath(target, DEFAULT_CONFIG_DIR);
    const invalid =
      pathError(target) ??
      (reserved ? "inside the configuration folder or a folder that is never synced" : null);
    if (invalid !== null) {
      throw new Error(
        `the report folder "${folder}" is not allowed (${invalid}) — change the report folder setting`
      );
    }
    const existing = this.app.vault.getAbstractFileByPath(folder);
    if (existing instanceof TFolder) return folder;
    if (existing !== null) {
      throw new Error(`"${folder}" is a file, not a folder — change the report folder setting`);
    }
    await this.app.vault.createFolder(folder);
    return folder;
  }

  /** Applies a scanned setup link. The device identity changes, so cached sync state goes. */
  async applySetup(payload: SetupPayload, opts: { backedUp?: boolean } = {}): Promise<void> {
    // Captured before the first mutation, and restored as a whole if anything below rejects.
    //
    // The rollback lives here rather than in the caller because only this method can reach the
    // rest of what it resets: settings alone are not the device. Putting back the fields while
    // leaving `#state`, `#sharedSettings` and `#keyMismatch` cleared would restore a device
    // that has forgotten its merge base — recoverable, but not "the way it was", and a caller
    // saying so would be making a claim it could not keep.
    const before = {
      settings: { ...this.settings },
      pending: this.#pendingEncryptionTransition,
      sourceKey: this.#rewriteSourceKey,
      suspendedToken: this.#suspendedToken,
      auditOwed: this.#auditOwed,
      eventOwed: this.#eventOwed,
      cooldownPaid: this.#cooldownPaid,
      conflicts: this.#lastConflicts,
      state: this.#state,
      shared: this.#sharedSettings,
      mismatch: this.#keyMismatch,
      // `saveSettings` recomputes this from the URL and, when it changes, clears the state and
      // re-arms the consent itself. Restoring the fields without it would leave the device
      // believing it had moved endpoint.
      stateServerUrl: this.#stateServerUrl,
    };
    const url = normalizeServerUrl(payload.url);
    const saving = this.#applySetupFields({ ...payload, url }, opts);
    const identity = this.#identity;
    try {
      await saving;
    } catch (error) {
      this.#checkIdentity(identity);
      Object.assign(this.settings, before.settings);
      this.#bindIdentity(true);
      this.#suspendedToken = before.suspendedToken;
      this.#auditOwed = before.auditOwed;
      this.#eventOwed = before.eventOwed;
      this.#cooldownPaid = before.cooldownPaid;
      this.#lastConflicts = before.conflicts;
      this.#pendingEncryptionTransition = before.pending;
      this.#rewriteSourceKey = before.sourceKey;
      this.#state = before.state;
      this.#sharedSettings = before.shared;
      this.#keyMismatch = before.mismatch;
      this.#stateServerUrl = before.stateServerUrl;
      // Best effort, and it is allowed to fail: the in-memory device is already back, and a
      // second failure here must not replace the original reason with a save error.
      try {
        await this.saveSettings();
      } catch {
        /* reported by the throw below, which carries the reason that actually matters */
      }
      throw error;
    }

    if (identity !== this.#identity) return;
    try {
      const head = await new SyncApi({
        baseUrl: this.settings.serverUrl,
        token: this.settings.accessToken,
        http: this.#boundHttp(),
      }).getHead();
      if (identity !== this.#identity) return;
      new Notice(
        `R2DO Sync configured as "${payload.name}"${payload.mode === "encrypted" ? " (encrypted)" : " (plaintext)"}. Remote head: ${head === null ? "(empty vault)" : shortSnapshot(head)}`,
        10_000
      );
      // A device that was just set up should not sit idle until someone finds the ribbon.
      // Interactive, so the mass-change guard may ask instead of silently parking.
      void this.syncNow();
    } catch (e) {
      if (identity !== this.#identity) return;
      new Notice(`R2DO Sync configured, but the connection test failed: ${message(e)}`, 0);
    }
  }

  /** The mutation half of `applySetup`, so its caller can roll the whole thing back. */
  async #applySetupFields(payload: SetupPayload, opts: { backedUp?: boolean }): Promise<void> {
    const sameEndpoint = endpointIdentity(payload.url) === this.#stateServerUrl;
    if (!sameEndpoint) {
      // A new vault may have no document, or only a subset of the shared keys.
      Object.assign(this.settings, extractSharedSettings(DEFAULT_SETTINGS));
      delete this.settings.carriedPolicy;
    }
    this.settings.serverUrl = payload.url;
    this.settings.accessToken = payload.token;
    this.settings.deviceName = payload.name;
    this.settings.encryptionMode = payload.mode;
    this.settings.masterKey = payload.mode === "encrypted" ? payload.key : "";
    this.settings.keyEndpoint = endpointIdentity(payload.url);
    // True for a pasted link (the sender's claim) and for a hand-typed key (the user is
    // reading it off their own backup). False only when this device just *minted* the key for
    // an empty vault — that key exists nowhere else yet, so it must pass the backup gate
    // before anything is uploaded, which `rebuild()` enforces via `backup-required`.
    this.settings.masterKeyBackedUp = opts.backedUp ?? true;
    this.settings.vaultSalt = payload.mode === "encrypted" ? payload.vaultSalt : "";
    // A device pointed at a vault it has never synced owes the first-pass acknowledgement
    // again: the reconciliation ahead of it is with a different set of remote files.
    this.settings.firstSyncAcknowledged = false;
    this.#pendingEncryptionTransition = null;
    this.#state = sameEndpoint ? setupState(this.#state) : null;
    this.#sharedSettings = null;
    this.#lastConflicts = [];
    this.#suspendedToken = null;
    this.#resetWork();
    this.#finishPolicyRewrite();
    this.#stateServerUrl = endpointIdentity(payload.url);
    this.#bindIdentity(true);
    await this.saveSettings();
  }

  /**
   * A client for credentials that are not saved yet.
   *
   * The setup form probes a URL and token the settings do not hold — that is the whole point
   * of it — so it cannot go through the engine's own API. One method rather than a `new
   * SyncApi` at each call site, so the transport stays injectable the way `api.ts` intends.
   */
  apiFor(baseUrl: string, token: string, current?: () => boolean): SyncApi {
    if (!token.trim()) throw new Error("set the server URL and access token in settings first");
    const http = this.#boundHttp();
    return new SyncApi({ baseUrl, token, http: async (url, req) => {
      if (current && !current()) throw new Error("sync configuration changed");
      return http(url, req);
    } });
  }

  /** Opens the mandatory one-time backup gate for the current generated key. */
  #promptBackupKey(): void {
    if (this.#backupModalOpen || this.settings.masterKey.trim() === "") return;
    const held = new ConnectionHold(this);
    this.#backupModalOpen = true;
    new BackupKeyModal(this.app, {
      key: this.settings.masterKey,
      onSaved: async () => {
        if (!held.check()) return;
        await this.#applyEncryptionTarget({
          mode: "encrypted",
          key: this.settings.masterKey,
          backedUp: true,
          vaultSalt: this.settings.vaultSalt,
        });
      },
      onClose: () => {
        if (!held.stale) this.#backupModalOpen = false;
      },
    }).open();
  }

  /**
   * Stages an explicit encryption/key target. Encrypted targets first pass through the
   * backup gate; established vaults then transform the remote snapshot with one CAS.
   */
  requestEncryptionTarget(
    mode: EncryptionMode,
    key: string,
    vaultSalt: string,
    opts: { minted?: boolean } = {}
  ): void {
    const identity = this.#identity;
    const trimmedKey = key.trim();
    if (mode === "encrypted") {
      try {
        parseMasterKey(trimmedKey);
        parseVaultSalt(vaultSalt);
      } catch (error) {
        new Notice(`Cannot change encryption: ${message(error)}`, 10_000);
        return;
      }
      if (this.#backupModalOpen) return;

      // **Creating the FIRST key persists before it prompts**, the same order `rebuild()`
      // uses. Otherwise the key is only shown: "I saved it" can fail after the user has
      // carefully written the key down, leaving them holding a backup of a key that never
      // belonged to any vault, and the next Generate mints a different one. Observed
      // 2026-08-31 on the agent-dummy vault.
      //
      // Scope is deliberately narrow. A key *change* on an established vault keeps the old
      // order, because there the key must not become this device's until the CAS migration
      // that rewrites the remote actually completes — persisting first would point the device
      // at a vault its snapshots are not encrypted for.
      // Stated by the caller, never inferred from device state. "No snapshot and no local
      // key" also describes a device joining an encrypted vault whose head happens to be
      // empty — and persisting a *replacement* key before its migration succeeds would adopt
      // this device onto a different key the moment the backup window is closed.
      const firstKey = opts.minted === true && !this.hasSyncedSnapshot && this.settings.masterKey.trim() === "";
      if (firstKey) {
        this.#backupModalOpen = true;
        // Activation rebuilds into backup-required, which opens the ordinary prompt.
        void this.#applyEncryptionTarget({ mode, key: trimmedKey, backedUp: false, vaultSalt })
          .catch((error: unknown) => {
            if (identity !== this.#identity) return;
            this.#backupModalOpen = false;
            new Notice(`Cannot create the vault key: ${message(error)}`, 0);
          });
        return;
      }

      this.#backupModalOpen = true;
      const held = new ConnectionHold(this);
      // A change on record is not dropped with the window: "Sync now" opens it again.
      const change = this.#pendingEncryptionTransition === null;
      let confirmed = false;
      new BackupKeyModal(this.app, {
        key: trimmedKey,
        change,
        onSaved: async () => {
          if (!held.check()) return;
          confirmed = true;
          await this.#applyEncryptionTarget({ mode, key: trimmedKey, backedUp: true, vaultSalt });
        },
        onClose: () => {
          if (held.stale) return;
          this.#backupModalOpen = false;
          if (change && !confirmed) new Notice("R2DO Sync: the encryption of this vault was not changed.", 10_000);
        },
      }).open();
      return;
    }
    void this.#applyEncryptionTarget({ mode, key: "", backedUp: true, vaultSalt: "" }).catch(
      (error) => new Notice(`Cannot change encryption: ${message(error)}`, 0)
    );
  }

  async #applyEncryptionTarget(target: PendingEncryptionTransition): Promise<void> {
    const identity = this.#identity;
    if (target.mode === "encrypted") parseVaultSalt(target.vaultSalt);
    const targetCrypto = target.mode === "encrypted" ? await VaultCrypto.fromText(target.key) : null;
    const currentKeyId = this.encryptionEnabled
      ? (await VaultCrypto.fromText(this.settings.masterKey)).keyId
      : null;
    const targetKeyId = targetCrypto?.keyId ?? null;
    this.#checkIdentity(identity);

    // With no local base, inspect the remote rather than assuming it is empty. A fresh
    // target can adopt an absent head or an exact existing mode/key; transforming a
    // different remote identity requires first syncing it in its current mode.
    if (this.#state?.lastSyncedHead == null) {
      if (!this.settings.serverUrl || !this.settings.accessToken) {
        throw new Error("set the server URL and access token before changing encryption");
      }
      const api = this.#transitionApi();
      const head = await api.getHead();
      if (head !== null) {
        const manifest = await api.getManifest(head);
        if (!remoteManifestMatchesTarget(manifest, targetKeyId)) {
          const remoteMode = manifest.v === 1 ? "plaintext" : `encrypted key ${manifest.keyId}`;
          throw new Error(
            `remote head is ${remoteMode}, not the requested target; configure that current ` +
            "mode/key and sync once to adopt it before running REKEY"
          );
        }
        // The clear keyId is only a claim. Adopting on it alone would discard this device's
        // current key for a header anyone with the sync token can write.
        if (!(await remoteAdoptableAsTarget(manifest, targetCrypto))) {
          throw new Error(
            `remote head ${shortSnapshot(head)} names the requested key but does not decrypt ` +
              "under it; refusing to adopt it"
          );
        }
      }
      this.#checkIdentity(identity);
      const previous = { ...this.settings };
      const shared = this.#sharedSettings;
      const pending = this.#pendingEncryptionTransition;
      this.#activateEncryptionTarget(target);
      this.#pendingEncryptionTransition = null;
      const saving = this.saveSettings();
      const activated = this.#identity;
      try {
        await saving;
      } catch (error) {
        if (activated !== this.#identity || target.backedUp || target.mode !== "encrypted") throw error;
        this.settings = previous;
        this.#sharedSettings = shared;
        this.#pendingEncryptionTransition = pending;
        this.#bindIdentity();
        new Notice(`The new key could not be saved, so encryption was not turned on: ${message(error)}`, 0);
        await this.rebuild();
      }
      return;
    }
    if (currentKeyId === targetKeyId) {
      this.#activateEncryptionTarget(target);
      this.#pendingEncryptionTransition = null;
      await this.saveSettings();
      return;
    }
    if (target.mode === "encrypted" && !target.backedUp) {
      this.requestEncryptionTarget(target.mode, target.key, target.vaultSalt);
      return;
    }
    // Learn what we are about to re-encrypt before relinquishing the source key.
    await this.#syncSharedSettings("pull");
    this.#checkIdentity(identity);
    const engine = this.#engine;
    const scheduler = this.#scheduler;
    if (engine === null || scheduler === null) {
      throw new Error("current encryption mode is not ready; fix its key before migrating");
    }

    this.#pendingEncryptionTransition = target;
    const base = this.#transitionBase();
    // Held across the rebuild, not just the migration: the block is released by the `finally`
    // only once a usable scheduler is installed again.
    await this.#withVaultRewrite(ENCRYPTION_REWRITE_BLOCK, async () => {
      await this.#persist();
      // Stopped, deliberately NOT retired. `#retireScheduler()` bumps `#generation`, and the
      // engine's `StateStore` refuses every load and save from an older generation — so
      // retiring here kills the migration this method is about to run, with "sync
      // configuration changed". The stopped scheduler therefore stays installed for the
      // duration, and `#vaultRewrite` above is what keeps a conflict choice from meeting it
      // and being told "sync scheduler stopped".
      await scheduler.stopAndWait();
      this.#checkIdentity(identity);
      let migrated: number;
      try {
        migrated = (await engine.migrateEncryption(targetCrypto)).files;
      } catch (error) {
        // A failure says nothing about whether the commit landed: the response can be lost
        // after the server took it, or the state save can fail after the commit. Only proof
        // that the remote is still in the source mode cancels the change; without proof
        // either way the change and the current key are both kept for the next start.
        this.#checkIdentity(identity);
        const outcome = await this.#transitionOutcome(base, targetCrypto);
        this.#checkIdentity(identity);
        if (outcome === "complete") {
          await this.#completeEncryptionTarget(target, targetCrypto);
          new Notice(ENCRYPTION_CHANGE_LANDED, 10_000);
          return;
        }
        if (outcome === "not-started") this.#pendingEncryptionTransition = null;
        await this.#persist();
        await this.rebuild();
        new Notice(
          `Encryption migration failed: ${message(error)}` +
            (outcome === "unverified" ? ` ${ENCRYPTION_CHANGE_KEPT}` : ""),
          0
        );
        throw error;
      }
      this.#checkIdentity(identity);
      await this.#completeEncryptionTarget(target, targetCrypto);
      new Notice(
        `R2DO Sync migrated ${migrated} file(s) to ${target.mode === "encrypted" ? "encrypted" : "plaintext"} storage.`,
        10_000
      );
    });
  }

  #transitionApi(): SyncApi {
    return new SyncApi({
      baseUrl: this.settings.serverUrl,
      token: this.settings.accessToken,
      http: this.#boundHttp(),
    });
  }

  /** This device's own record of where it stands, captured before an attempt changes it. */
  #transitionBase(): TransitionBase | null {
    const state = this.#state;
    if (state === null) return null;
    return { lastSyncedHead: state.lastSyncedHead, files: state.files, keyId: state.keyId ?? null };
  }

  /**
   * Where a transition stands on the remote, judged by `classifyTransition`. A remote that
   * cannot be asked is `unverified` — never a reason to drop the change or the key.
   */
  async #transitionOutcome(
    base: TransitionBase | null,
    targetCrypto: VaultCrypto | null
  ): Promise<TransitionOutcome> {
    const identity = this.#identity;
    try {
      const api = this.#transitionApi();
      const head = await api.getHead();
      const manifest = head === null ? null : await api.getManifest(head);
      const sourceCrypto = this.encryptionEnabled
        ? await VaultCrypto.fromText(this.settings.masterKey)
        : null;
      const outcome = await classifyTransition({
        head,
        manifest,
        base,
        current: this.#transitionBase(),
        sourceCrypto,
        targetCrypto,
      });
      // A crash between CAS and state save must not discard the merge base (in
      // particular the verified disk spellings). Install only the proven child's
      // actual path map, never source ciphertext references under the new key.
      const keyId = targetCrypto?.keyId ?? null;
      const state = this.#state;
      if (outcome === "complete" && manifest && state && (state.keyId ?? null) !== keyId) {
        const files = manifest.v === 1 ? manifest.files :
          parseFileEntries(await targetCrypto!.decryptJson(manifest.enc, manifestAad(manifest)));
        this.#checkIdentity(identity);
        if (Object.keys(files).length === Object.keys(state.files).length &&
            Object.keys(files).every(path => Object.hasOwn(state.files, path) &&
              state.files[path].h === files[path].h && state.files[path].size === files[path].size)) {
          this.#state = { lastSyncedHead: head, files, keyId, aliases: state.aliases,
            remoteOnly: state.remoteOnly, lines: state.lines, markdownRenames: state.markdownRenames };
        }
      }
      return outcome;
    } catch (error) {
      console.warn("R2DO Sync: could not check the encryption change against the remote", error);
      return "unverified";
    }
  }

  /** The target is in effect on the remote; make it this device's mode and key. */
  async #completeEncryptionTarget(
    target: PendingEncryptionTransition,
    targetCrypto: VaultCrypto | null
  ): Promise<void> {
    if (this.#policyPublishable()) {
      this.#rewriteSourceKey = this.settings.masterKey;
      this.settings.rewritePolicyRev = this.#policyAbsent ? 0 : this.#sharedSettings?.rev.rev ?? 0;
    }
    this.#activateEncryptionTarget(target);
    this.#pendingEncryptionTransition = null;
    // An authenticated target with different content still requires a fresh pull.
    if ((this.#state?.keyId ?? null) !== (targetCrypto?.keyId ?? null)) this.#state = null;
    // Force the settings document to be rewritten under the target mode/key.
    this.#sharedSettings = null;
    await this.saveSettings();
  }

  #activateEncryptionTarget(target: PendingEncryptionTransition): void {
    const next = activateEncryptionState(this.settings, {
      encryptionMode: target.mode,
      masterKey: target.key,
      masterKeyBackedUp: target.backedUp,
      vaultSalt: target.vaultSalt,
    });
    if (this.settings.vaultSalt !== next.vaultSalt) this.#sharedSettings = null;
    this.settings.encryptionMode = next.encryptionMode;
    if (next.masterKey !== this.settings.masterKey) this.settings.keyEndpoint = this.#stateServerUrl;
    this.settings.masterKey = next.masterKey;
    this.settings.masterKeyBackedUp = next.masterKeyBackedUp;
    this.settings.vaultSalt = next.vaultSalt;
  }

  /** Startup and repeated presses share both the verification and at most one pass. */
  async #recoverEncryption(manual: boolean): Promise<boolean> {
    if (this.#recovery) {
      this.#recovery.manual ||= manual;
      return this.#recovery.done;
    }
    const target = this.#pendingEncryptionTransition;
    if (!target || this.#backupModalOpen) return false;
    if (target.mode === "encrypted" && !target.backedUp) {
      this.requestEncryptionTarget(target.mode, target.key, target.vaultSalt);
      return false;
    }
    const run = { target, manual, done: Promise.resolve(false) };
    this.#recovery = run;
    run.done = this.#resumeEncryptionTransition().then(async () => {
      if (!run.manual || this.#recovery !== run || this.#unloaded || this.#pendingEncryptionTransition) return false;
      await this.#manualPass({});
      return this.#recovery === run;
    }).finally(() => {
      if (this.#recovery === run) this.#recovery = null;
    });
    return run.done;
  }

  /** Resume a crash-interrupted transition before any automatic pass can run. */
  async #resumeEncryptionTransition(): Promise<void> {
    const identity = this.#identity;
    const pending = this.#pendingEncryptionTransition;
    if (pending === null) return;
    if (!this.settings.serverUrl || !this.settings.accessToken) {
      new Notice(ENCRYPTION_RESUME_UNVERIFIED, 0);
      return;
    }
    try {
      if (pending.mode === "encrypted") parseVaultSalt(pending.vaultSalt);
      const targetCrypto = pending.mode === "encrypted" ? await VaultCrypto.fromText(pending.key) : null;
      this.#checkIdentity(identity);
      // No snapshot of its own: nothing was migrated, and adoption checks the remote itself.
      if (this.#state?.lastSyncedHead == null) {
        await this.#applyEncryptionTarget(pending);
        return;
      }
      const outcome = await this.#transitionOutcome(this.#transitionBase(), targetCrypto);
      this.#checkIdentity(identity);
      if (outcome === "complete") {
        if (this.settings.syncSettings && this.#sharedSettings === null) {
          await this.#syncSharedSettings("pull");
          this.#checkIdentity(identity);
        }
        await this.#completeEncryptionTarget(pending, targetCrypto);
        return;
      }
      if (outcome === "unverified") {
        new Notice(ENCRYPTION_RESUME_UNVERIFIED, 0);
        return;
      }
      await this.#applyEncryptionTarget(pending);
    } catch (error) {
      if (identity !== this.#identity) return;
      await this.rebuild();
      new Notice(`R2DO Sync could not resume encryption migration: ${message(error)}`, 0);
    }
  }

  async #report(result: SyncResult): Promise<void> {
    const at = Date.now();
    this.#log = appendLog(this.#log, entryFromResult(result, at), this.settings.logEntries);
    this.#progress = null;
    if (result.status === "committed" || result.status === "pulled" || result.status === "unchanged") {
      delete this.settings.firstPassPending;
      this.#lastSuccessAt = at;
    } else {
      this.#dropPendingConsent();
      this.#lastFailureAt = at;
    }

    // The vault halt is the other face of a wrong key, and the usual one on a vault with no
    // shared-settings document yet. Same cure, so it earns the same inline offer.
    if (result.status === "halted" && SyncEngine.isWrongKeyHalt(result.reason)) {
      this.#keyMismatch = result.reason;
    }

    this.#notify(result);
    this.#reportConflicts(result);
    this.#phase =
      result.status === "halted"
        ? "halted"
        : result.status === "needs-decision" || result.status === "needs-continuity"
          ? "decision"
          : "idle";
    this.#renderStatus();
    await this.#persist();
  }

  /**
   * Conflicts get their own message on EVERY pass, unattended ones included — unlike an
   * ordinary "up to date", a conflict is exactly the event a user must not miss. A watched
   * pass opens the detail modal directly; a background one gets a notice pointing at the
   * review command instead, because there may be no one at the screen to dismiss a modal.
   *
   * Both of those are governed by the `conflicts` category, the modal included. Auto-opening a
   * window is a *larger* interruption than the notice beside it, so a device that asked not to
   * be told about conflicts must not get one — a category that silenced the quiet half and
   * kept the loud half would be worse than no setting.
   *
   * The record is not governed. `#lastConflicts` is assigned before any of it, so the conflicts
   * are still on disk, still counted on the settings page, and still listed by "Review and
   * resolve conflicts". Silencing loses the prompt, never the evidence.
   */
  #reportConflicts(result: SyncResult): void {
    const details = result.conflictDetails;
    if (details.length === 0) return;
    // Kept before anything is decided: the record is not what the setting governs.
    this.#lastConflicts = details;
    const how = conflictReport({
      level: this.noticeLevel,
      interactive: this.#interactive > 0,
    });
    if (how === "none") return;
    if (how === "modal") {
      void this.openConflictReview();
      return;
    }
    const names = details.map((c) => c.path);
    const shown = names.slice(0, 3).join(", ");
    const more = names.length > 3 ? ` +${names.length - 3} more` : "";
    // "Pick a side" is only true when there are two files here to pick between. Push-only
    // keeps the other version in the snapshot, and an overwrite mode discarded it outright;
    // sending the user to a window that can only explain itself should say so first.
    const advice = details.some((c) => isResolvable(c))
      ? 'Run "Review and resolve conflicts" to see the differences and pick a side.'
      : 'Run "Review and resolve conflicts" for what happened to each one.';
    this.#say(
      "conflicts",
      `${names.length} conflict${names.length === 1 ? "" : "s"} — ${shown}${more}. ${advice}`,
      15_000
    );
  }

  /** The conflicts from the most recent pass that reported any, newest batch only. */
  get lastConflicts(): ConflictInfo[] {
    return this.#lastConflicts;
  }

  /** How the hotkey manager keys "Sync now": qualified with this plugin's id. */
  get syncCommandId(): string {
    return `${this.manifest.id}:${SYNC_COMMAND}`;
  }

  /** What to type into Settings → Hotkeys to find this plugin's commands. */
  get hotkeySearchQuery(): string {
    return this.manifest.name;
  }

  /**
   * Opens the conflict view on the outstanding batch, wired so a choice actually resolves the
   * file.
   *
   * The batch is checked against the disk first. It survives restarts, and every way a pair
   * can leave — resolved on another device and the deletion pulled here, the note renamed, a
   * copy deleted by hand — is invisible to a list that is only ever replaced wholesale. The
   * window used to offer buttons for those, and every click failed with "it was already
   * resolved", which is true and useless.
   */
  async openConflictReview(): Promise<void> {
    const identity = this.#identity;
    const batch = this.#lastConflicts;
    const versions = new Map<string, string | null>();
    // Every caller starts this and walks away, so a rejection here would surface as nothing
    // at all: no window, no notice, an unhandled promise. Failing to *check* the disk is not
    // a reason to withhold the list — resolution re-checks each pair at click time anyway.
    let outstanding = batch;
    // Kept for the window: `pruneResolved` only drops pairs whose *copy* has gone, and in the
    // ordinary layout the other side is the note's own path. Without this the window offers
    // buttons for a note that was deleted after the conflict was recorded, every one of them
    // fails with "is gone", and the entry can never clear.
    let present: ReadonlySet<string> = new Set<string>();
    try {
      present = await this.#presentPaths(batch, versions);
      outstanding = pruneResolved(batch, present);
    } catch (e) {
      new Notice(
        `R2DO Sync could not check which conflicts are still on disk: ${message(e)}. ` +
          "Showing the recorded list; some entries may already be resolved.",
        10_000
      );
    }
    if (identity !== this.#identity || batch !== this.#lastConflicts) return;
    const cleared = batch.length - outstanding.length;
    if (cleared > 0) {
      this.#lastConflicts = outstanding;
      await this.#persist();
      new Notice(
        `R2DO Sync: ${cleared} conflict${cleared === 1 ? " was" : "s were"} already resolved ` +
          "elsewhere, so they are no longer listed.",
        8000
      );
    }
    if (identity !== this.#identity) return;
    new ConflictReportModal(
      this.app,
      outstanding,
      {
        readText: async (path) => {
          if (identity !== this.#identity || !present.has(path)) return null;
          try {
            const bytes = await new ObsidianVault(this.app).read(path);
            return await sha256Hex(bytes) === versions.get(path) ? decodeText(bytes) : null;
          } catch {
            return null;
          }
        },
        resolve: async (info, choice, hooks) => {
          try {
            this.#checkIdentity(identity);
            await this.#exclusive(() => this.#resolveConflictOnDisk(info, choice, versions), hooks);
          } catch (error) {
            if (identity !== this.#identity) {
              throw new Error("the connection changed while this was open. Open it again.", { cause: error });
            }
            throw error;
          }
        },
      },
      present
    ).open();
  }

  /** Bind each window to the bytes it can display, including binary files and absence. */
  async #presentPaths(
    conflicts: readonly ConflictInfo[], versions: Map<string, string | null>
  ): Promise<Set<string>> {
    const vault = new ObsidianVault(this.app);
    const wanted = new Set<string>();
    for (const info of conflicts) {
      if (!isResolvable(info)) continue;
      wanted.add(info.path);
      if (info.copy !== null) wanted.add(info.copy);
    }
    const present = new Set<string>();
    await mapPool([...wanted], this.settings.lanes, async (path) => {
      if (await vault.exists(path)) {
        versions.set(path, await sha256Hex(await vault.read(path)));
        present.add(path);
      } else versions.set(path, null);
    });
    return present;
  }

  /**
   * Carries out the user's choice for one conflict.
   *
   * The disk is re-read here rather than trusting what the modal was drawn from: a pass may
   * have parked this copy minutes ago and the user may have edited or deleted either side since.
   * Overwriting an edit made in that window is precisely the loss this feature exists to
   * prevent, so a missing side stops with a message instead.
   *
   * Keeping a side moves bytes; only "combine" writes text. That is what makes the choice work
   * on an attachment, which is the very kind of file that cannot be merged in the first place.
   *
   * Nothing is committed. The next ordinary pass publishes the outcome, which keeps this off the
   * commit path entirely.
   */
  async resolveConflict(
    info: ConflictInfo,
    choice: ConflictChoice,
    hooks?: ExclusiveHooks
  ): Promise<void> {
    const versions = new Map<string, string | null>();
    const read = this.#presentPaths([info], versions);
    // The lane may reject before it ever runs the operation.
    void read.catch(() => {});
    await this.#exclusive(async () => {
      await read;
      await this.#resolveConflictOnDisk(info, choice, versions);
    }, hooks);
  }

  /**
   * Runs a local vault mutation in the scheduler's exclusive lane, so it cannot overlap a pass.
   *
   * Shared by conflict resolution and the empty-folder cleanup: both write to the vault outside
   * a sync, and both must therefore queue behind one rather than race it.
   */
  async #exclusive<T>(run: () => Promise<T>, hooks?: ExclusiveHooks): Promise<T> {
    // Checked before anything is queued: these rewrites run for as long as they run, and a
    // button that waits minutes is the dead-button complaint again rather than a fix for it.
    if (this.#vaultRewrite !== null) throw new Error(this.#vaultRewrite);
    const identity = this.#identity;
    return await this.#runMaintenance(async () => {
      this.#checkIdentity(identity);
      if (this.#vaultRewrite !== null) throw new Error(this.#vaultRewrite);
      return await run();
    }, hooks);
  }

  /**
   * Holds the whole-vault-rewrite block for one operation.
   *
   * Restores the previous reason rather than clearing, so a rewrite that runs a sync inside
   * itself — `forcePull` publishes its result — does not unblock halfway through.
   */
  async #withVaultRewrite<T>(reason: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#vaultRewrite;
    this.#vaultRewrite = reason;
    try {
      return await run();
    } finally {
      this.#vaultRewrite = previous;
      // Oversized-Markdown work deferred by the rewrite is owed now.
      if (previous === null) this.#requestLargeMarkdownDrain();
    }
  }

  async #resolveConflictOnDisk(
    info: ConflictInfo, choice: ConflictChoice, reviewed: ReadonlyMap<string, string | null>
  ): Promise<void> {
    const identity = this.#identity;
    const vault = new ObsidianVault(this.app);
    const sides = conflictSides(info);
    const expected = new Map([sides.mine, sides.theirs].map(path => [path, reviewed.get(path)]));
    let written = false;
    const read = async (path: string): Promise<Uint8Array | null> => {
      const bytes = await vault.exists(path) ? await vault.read(path) : null;
      if ((bytes === null ? null : await sha256Hex(bytes)) !== expected.get(path)) {
        // Not said of a file that was never read for the window, nor once a part is written.
        throw new Error(
          written || expected.get(path) === undefined ? `file "${path}" changed on disk` : PAIR_CHANGED
        );
      }
      this.#checkIdentity(identity);
      return bytes;
    };
    const check = (target: string) => async () => {
      await read(target === info.path ? info.copy! : info.path);
      await read(target);
    };
    const present = new Set<string>();
    const text = async (path: string) => {
      const bytes = await read(path);
      if (bytes === null) return null;
      present.add(path);
      return choice === "combine" ? decodeText(bytes) : null;
    };
    const ops = planResolutionOnDisk(info, choice, {
      present, mine: await text(sides.mine), theirs: await text(sides.theirs),
    });
    const write = async (path: string, bytes: Uint8Array) => {
      const hash = await sha256Hex(bytes);
      await vault.write(path, bytes, check(path));
      // A later trash must still find our own write, not an intervening edit.
      expected.set(path, hash);
      written = true;
    };
    for (const move of ops.promotes) await write(move.to, (await read(move.from))!);
    for (const op of ops.writes) await write(op.path, new TextEncoder().encode(op.text));
    for (const path of ops.removes) await vault.remove(path, check(path));
    this.#checkIdentity(identity);

    // Decided is decided, "keep both" included: what the list shows is what is still open.
    this.#lastConflicts = this.#lastConflicts.filter((c) => c !== info && c.copy !== info.copy);
    await this.#persist();
  }

  async #reportError(e: Error): Promise<void> {
    this.#log = appendLog(this.#log, entryFromError(e, Date.now()), this.settings.logEntries);
    this.#lastFailureAt = Date.now();
    this.#progress = null;
    this.#phase = "idle";
    this.#renderStatus();
    // Governed like every other status notice. The failure itself is not suppressed — it is in
    // the log, `lastFailureAt` has moved, and the status bar reads the failure — so what a
    // silenced device loses is the interruption, not the evidence.
    this.#say("problems", `error: ${e.message}`, 10_000);
    await this.#persist();
  }

  /**
   * How much this device says. Read fresh at every call site rather than cached, because
   * settings can be rewritten mid-pass by an applied shared-settings document.
   */
  get noticeLevel(): NoticeLevel {
    return this.settings.noticeLevel;
  }

  /**
   * The configured name, or "" when it is switched off or blank.
   *
   * Trimmed here rather than on save, so a stray space cannot produce a notice that begins with
   * one — and so the stored value stays exactly what the user typed.
   */
  get noticeName(): string {
    return this.settings.showNoticePrefix ? this.settings.noticePrefix.trim() : "";
  }

  /**
   * A notice's text with the configured name in front of it.
   *
   * The name is a prefix rather than part of each message, so that turning it off leaves a
   * sentence rather than a hole: every message below is written to read correctly both as
   * "R2DO Sync halted: …" and as "halted: …".
   */
  #prefixed(text: string): string {
    const name = this.noticeName;
    // A leading newline is the caller asking for the message to sit on its own line BELOW the
    // name. With no name there is nothing to sit below, so it would render as a blank first
    // line — the label's absence should cost the row it occupied, not leave a hole where it was.
    if (name === "") return text.startsWith(NL) ? text.slice(NL.length) : text;
    return text.startsWith(NL) ? `${name}${text}` : `${name} ${text}`;
  }

  /**
   * Raises a notice only if its category is enabled on this device.
   *
   * Every self-initiated sync notice goes through here or through `#sayUnwatched`, which is
   * what makes the `silent` level mean silence rather than "quieter in the places someone
   * remembered". A notice that answers a click calls `new Notice` directly and is deliberately
   * not routed here.
   *
   * **This one is for a notice raised from inside a pass**, which every caller of it is: the
   * summary, what the pass pulled or skipped, a conflict, a halt, an unanswered question, a
   * failure. Those are what someone who just tapped "Sync now" is waiting for, so they read
   * `#levelNow()` and are promoted while the user is watching.
   *
   * Anything raised by a timer or a callback that is **not** part of a pass must use
   * `#sayUnwatched` instead. `#interactive` describes the moment, not the notice, so a
   * background failure that merely overlaps a hand-started action would otherwise be promoted
   * by it — putting an unrelated message on the screen of a device that asked for silence.
   */
  #say(category: NoticeCategory, text: string, durationMs?: number): void {
    if (!noticeAllowed(this.#levelNow(), category)) return;
    new Notice(this.#prefixed(text), durationMs);
  }

  /**
   * The same gate at the **stored** level, for the one notice nobody is waiting on.
   *
   * The debounced shared-settings push is a timer with no pass behind it: it is scheduled by
   * whichever save happened to move a shared value, fires two seconds later, and its failure
   * is not an answer to anything. Reading `#levelNow()` there would mean a silenced device
   * announcing a settings-publish failure purely because the timer landed inside an unrelated
   * manual sync or a force-action confirmation — the exact "sync nobody asked for" case the
   * ladder exists to govern.
   *
   * One caller today, and it should stay that way: prefer `#say` unless the notice genuinely
   * has no pass behind it.
   */
  #sayUnwatched(category: NoticeCategory, text: string, durationMs?: number): void {
    if (!noticeAllowed(this.noticeLevel, category)) return;
    new Notice(this.#prefixed(text), durationMs);
  }

  /**
   * The level to judge a notice by **right now**, which is not always the stored one.
   *
   * While the user is inside an action they started — "Sync now", the ribbon, a hotkey, a force
   * push or pull, a reroot — `alwaysReportManualSync` lifts the pass to `all`, so the summary
   * and any problem it hit reach the screen whatever the ladder is set to. The instant the
   * action ends, `#interactive` falls back to zero and the timer is governed exactly as before.
   *
   * Read fresh at every call rather than captured at the start of a pass, for the same reason
   * `noticeLevel` is: an applied shared-settings document can rewrite the level mid-pass.
   *
   * Deliberately not consulted by `#reportConflicts`, which reads the stored level: this raises
   * messages and must never be the thing that opens a window.
   */
  #levelNow(): NoticeLevel {
    return passNoticeLevel({
      level: this.noticeLevel,
      interactive: this.#interactive > 0,
      alwaysManual: this.settings.alwaysReportManualSync,
    });
  }

  #notify(result: SyncResult): void {
    const changed = passChangedSomething(result);
    // A pass that stopped never reaches the summary — "up to date" above a notice saying
    // nothing was done is a false statement — so the snapshot line has to ride on the notice
    // that explains the stop instead. Deciding it once, here, is what keeps the id to exactly
    // one notice per pass: a halted pass that also pulled files would otherwise print it on
    // the `changes` line below AND on the halt.
    const stopped =
      result.status === "halted" ||
      result.status === "needs-decision" ||
      result.status === "needs-continuity";
    const headOn = this.settings.showHeadInNotice;
    // The stop notices are sticky (duration 0) and the lines above them are not, so on a
    // stopped pass the id goes where it will still be on screen when someone reads it.
    const withHead = (text: string): string =>
      headOn ? `${text}${NL}${describeHead(result)}` : text;
    if (announcePass({ level: this.#levelNow(), result })) {
      const verbose = this.settings.verboseSyncNotice;
      const head = headOn && !stopped;
      // A named list takes longer to read than "up to date", and a pass that moved nothing
      // should not linger on screen. An id is worth a little longer than that, though: it is
      // there to be read off, and often copied against the history window.
      const duration = !changed ? (head ? 6_000 : 4_000) : verbose ? 12_000 : 8_000;
      const detail = describePass(result, { verbose, head });
      new Notice(this.#prefixed(`${NL}${detail}`), duration);
    } else if (result.pulled > 0) {
      // Files changed under the user without them asking. This used to be the floor no setting
      // could remove; it is now its own category, because a device asked to be silent has a
      // status bar to say so and a popup it did not want is still a popup.
      this.#say(
        "changes",
        stopped
          ? `changed ${result.pulled} local file(s)`
          : withHead(`changed ${result.pulled} local file(s)`)
      );
    }
    if (result.skipped.length > 0) {
      const detail = result.skipped
        .slice(0, 5)
        .map((s) => `${s.path} (${s.reason})`)
        .join("\n");
      this.#say("problems", `skipped ${result.skipped.length} file(s):\n${detail}`, 10_000);
    }
    if (result.conflicts.length > 0) {
      const copies = new Map(result.conflictDetails.map(info => [info.copy, info]));
      const locations = result.conflicts.slice(0, 5).map(path => {
        const info = copies.get(path);
        if (!info) return `The other version is in: ${path}`;
        // A case collision can park a different remote spelling alongside
        // the remote winner. In that case "kept" cannot identify a device.
        const marker = path.lastIndexOf(".conflict-");
        const dot = path.lastIndexOf(".");
        const original = path.slice(0, marker) + (dot > marker ? path.slice(dot) : "");
        const owner = marker < 0 || original !== info.path ? "The other version is in:"
          : info.kept === "theirs" ? "This device's version is in:" : "The other device's version is in:";
        return `${owner} ${info.snapshotOnly ? "Snapshot history: " : ""}${path}`;
      });
      this.#say("conflicts", `could not merge ${result.conflicts.length} file(s).\n${locations.join(NL)}`, 0);
    }
    if (result.status === "halted") {
      this.#say("problems", withHead(`halted: ${result.reason}`), 0);
      return;
    }
    if (result.status === "needs-decision") {
      const { deletes, overwrites, percent } = result.summary;
      this.#say(
        "problems",
        withHead(
          `paused: the remote would delete ${deletes.length} and overwrite ` +
            `${overwrites.length} file(s) here — ${percent}% of this vault. Run "Sync now" to ` +
            `review and choose what happens.`
        ),
        0
      );
    }
    if (result.status === "needs-continuity") {
      // "Nothing was published" and not "nothing was changed": an earlier turn of the same
      // pass may have applied a snapshot whose history it did confirm, and `result.pulled`
      // has its own notice above saying so.
      this.#say(
        "problems",
        withHead(
          "paused: it could not trace the remote's current snapshot back to the one " +
            `this device last synced (${result.continuity.reason}). Nothing was published. Run ` +
            '"Sync now" to see what was checked and decide.'
        ),
        0
      );
    }
  }

  #renderStatus(): void {
    const lock = this.encryptionEnabled ? "🔒 " : "";
    if (this.#statusBar) {
      this.#statusBar.setText(`Sync: ${lock}${this.#statusText()}`);
      this.#statusBar.setAttr("aria-label", this.#statusTooltip());
    }
    // On mobile this tooltip is the whole status display, so it carries the same text the
    // desktop status bar shows rather than a fixed label.
    if (this.#ribbon) {
      setIcon(this.#ribbon, this.#phase === "syncing" ? "loader-circle" : "refresh-cw");
      this.#ribbon.setAttr("aria-label", `R2DO Sync: ${lock}${this.#statusText()}`);
    }
  }

  #statusText(): string {
    if (this.#progress) return this.#progress;
    switch (this.#phase) {
      case "unconfigured":
        return "not configured";
      case "syncing":
        return "syncing…";
      case "halted":
        return "HALTED";
      case "decision":
        return "action needed";
      case "backup-required":
        return "BACK UP KEY";
      case "first-sync":
        return "CONFIRM FIRST SYNC";
      case "idle":
        // Held for as long as automatic sync is: "synced 1m ago" would read as if it were not.
        // A cooldown stops holding at its deadline, and the periodic refresh re-reads it.
        if (this.recoveryPaused) return RECOVERY_PAUSED_STATUS;
        return this.automaticSyncPaused ? RECOVERY_LOG_FAILED_STATUS : this.#lastPassText();
    }
  }

  /**
   * A failure has to stay visible: without this the bar would read "synced 2h ago" while
   * every pass since has been failing, which is exactly the silence this is meant to break.
   */
  #lastPassText(): string {
    const now = Date.now();
    const failed = this.#lastFailureAt;
    const ok = this.#lastSuccessAt;
    if (failed !== undefined && (ok === undefined || failed > ok)) {
      return `failed ${relativeTime(failed, now)}`;
    }
    if (ok !== undefined) return `synced ${relativeTime(ok, now)}`;
    return "never synced";
  }

  #statusTooltip(): string {
    const last = this.#log[0];
    if (!last) return "R2DO Sync — click to sync now";
    const when = new Date(last.at).toLocaleString();
    return `R2DO Sync — last pass ${last.status} at ${when}\n${last.detail || "no changes"}\nClick to sync now`;
  }

  async #persist(acknowledge = false): Promise<void> {
    const data: PersistedData = {
      settings: {
        ...this.settings,
        rewriteSourceKey: this.#rewriteSourceKey,
        automaticWork: this.#cooldownOwed ? "cooldown" : this.#eventOwed ? "event" : this.#auditOwed ? "audit" : undefined,
        firstSyncAcknowledged: acknowledge || this.settings.firstSyncAcknowledged,
        firstPassPending: acknowledge && !this.hasSyncedSnapshot ? true : this.settings.firstPassPending,
      },
      state: this.#state,
      stateServerUrl: this.#stateServerUrl,
      suspendedToken: this.#suspendedToken,
      log: this.#log,
      lastSuccessAt: this.#lastSuccessAt,
      lastFailureAt: this.#lastFailureAt,
      sharedSettings: this.#sharedSettings,
      lastConflicts: this.#lastConflicts,
      pendingEncryptionTransition: this.#pendingEncryptionTransition,
    };
    const identity = this.#identity;
    const { automaticWork, firstPassPending, rewritePolicyRev } = data.settings;
    const owner = automaticWork || firstPassPending || rewritePolicyRev !== undefined
      ? this.#workFingerprint() : null;
    const save = this.#persistChain.then(async () => {
      if (owner) data.settings.workOwner = await owner;
      if (identity === this.#identity || (this.#unloaded && identity === this.#identity - 1)) return this.saveData(data);
    });
    this.#persistChain = save.catch(() => {});
    await save;
  }

  async saveSettings(): Promise<void> {
    // Invalidate the old store/report callbacks before the first await. Settings controls
    // mutate the object just before calling this method.
    const generation = this.#retireScheduler();
    const nextStateServerUrl = endpointIdentity(this.settings.serverUrl);
    const previous = this.#credentials;
    if (this.settings.accessToken !== previous.accessToken) this.#suspendedToken = null;
    if (nextStateServerUrl !== this.#stateServerUrl) {
      if (this.settings.accessToken && this.settings.accessToken === previous.accessToken) {
        this.#suspendedToken = { endpoint: previous.endpoint, token: previous.accessToken };
        this.settings.accessToken = "";
      }
      if (this.#suspendedToken?.endpoint === nextStateServerUrl) {
        this.settings.accessToken = this.#suspendedToken.token;
        this.#suspendedToken = null;
      }
      this.#resetWork();
      this.settings.carriedPolicy = sharedFingerprint(this.settings);
      this.#finishPolicyRewrite();
      this.#lastConflicts = [];
      this.#pendingEncryptionTransition = null;
      this.#state = null;
      // A different server's settings document has nothing to do with this one.
      this.#sharedSettings = null;
      // Nor does the consent. It was given for the files of one vault, and the pass ahead
      // reconciles against a different set — which is precisely why `applySetup` already
      // re-arms it. Typing a new URL into the field has to mean the same thing.
      this.settings.firstSyncAcknowledged = false;
    }
    this.#stateServerUrl = nextStateServerUrl;
    this.#bindIdentity();
    await this.#persist();
    if (generation !== this.#generation) return;
    // Before the rebuild's awaits: a new interval is live as soon as the value is stored,
    // whether or not the engine behind it could be rebuilt.
    this.#restartAutoSyncTimer();
    await this.#finishRebuild(generation);
    if (generation !== this.#generation) return;
    this.#schedulePushSharedSettings();
    this.#settingTab?.connectionSettled();
  }
}

/** Compact local timestamp for generated filenames: yymmdd-HHmm. */
function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getFullYear() % 100)}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/**
 * "3 local files (a.md, b.md, +1 more)". The count is what the decision turns on; a few
 * names are the sanity check that it is the right set — a full list would be a wall of text
 * in a modal nobody then reads.
 */
function describePaths(paths: string[], noun: string): string {
  const head = `${paths.length} ${noun}${paths.length === 1 ? "" : "s"}`;
  if (paths.length === 0) return head;
  const shown = paths.slice(0, 5);
  const rest = paths.length - shown.length;
  return `${head} (${shown.join(", ")}${rest > 0 ? `, +${rest} more` : ""})`;
}

/**
 * The empty folders this device may actually offer to remove, from the walk's deepest-first list.
 *
 * A folder is offered only when everything beneath it is offered too. Scope is decided per
 * path, so an exclude glob like `Archive/**` can put a child out of scope while its parent
 * stays in — and that parent cannot be removed while the excluded child still stands. Listing
 * it would promise a removal that has to fail, and then report it as "no longer empty", which
 * it never was. Deepest-first is what lets one pass decide this: a child is always seen before
 * its parent.
 */
function offerable(found: readonly string[], inScope: (path: string) => boolean): string[] {
  const blocked = new Set<string>();
  const offered: string[] = [];
  for (const folder of found) {
    if (inScope(folder) && !blocked.has(folder)) {
      offered.push(folder);
      continue;
    }
    for (const dir of ancestorDirs(folder)) blocked.add(dir);
  }
  return offered;
}

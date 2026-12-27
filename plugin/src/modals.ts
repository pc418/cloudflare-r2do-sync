// Every dialog the plugin opens, each with the helpers only dialogs use.
// Imports `main.ts` for types only, so the plugin can import this file without a cycle.

import { App, Modal, Notice, Setting, type ButtonComponent } from "obsidian";
import qrcode from "qrcode-generator";
import { deriveMasterKeyFromPassphrase, parseVaultSalt } from "./crypto";
import {
  conflictDiff,
  conflictSides,
  choiceBlockedReason,
  isResolvable,
  latestSide,
  missingSides,
  unresolvableReason,
  type ConflictChoice,
} from "./conflict-resolve";
import {
  type ChangesUnknown,
  type ConflictInfo,
  type ContinuityDecision,
  type ContinuitySummary,
  type MassChangeDecision,
  type MassChangeSummary,
  type RestoreInspection,
  type RestoreOutcome,
  type SnapshotChange,
  type SnapshotChanges,
  type SnapshotInfo,
  type HistoryListing,
  type HistoryOptions,
  type SyncPreview,
} from "./sync";
import {
  HISTORY_GRANULARITIES,
  isHistoryGranularity,
  type HistoryGranularity,
  type SnapshotGroup,
} from "./history-groups";
import type { FileEntry } from "./types";
import { relativeTime } from "./log";
import { shortSnapshot } from "./notify";
import type { ExclusiveHooks } from "./queue";
import {
  SETUP_ACTION,
  decodeSetupPayload,
  encodeSetupPayload,
  encodeSetupUri,
  parseSetupText,
  type SetupPayload,
} from "./setup-link";
import type LogSyncPlugin from "./main";
import { ConnectionHold, message, endpointIdentity, markDestructive } from "./ui-common";

/** What a pressed conflict-choice button says while it waits, and while it works. */
const QUEUED_LABEL = "Waiting for the current sync…";
const RESOLVING_LABEL = "Resolving…";

/**
 * A secret shown where it can be read and copied by hand. A `Notice` cannot do this job — it
 * floats over the page until it is dismissed, cannot be selected on a phone, and is what ends
 * up in a screenshot.
 *
 * This field is the *only* export route: the plugin does not touch `navigator.clipboard`, so
 * it asks for no clipboard permission and cannot be refused one. Copying is the user's own
 * action, in their own app, which is also the only version of this that behaves the same on
 * desktop, on mobile, and under a permission prompt nobody read.
 */
function secretField(parent: HTMLElement, value: string, label: string): HTMLTextAreaElement {
  // The class is what makes it legible: full width, monospace, and breaking mid-token. A
  // setup link is ~400 unbroken base64 characters, and the default box shows about a dozen
  // of them — which is how "you can see the link now" shipped as a mystery empty box.
  const field = parent.createEl("textarea", { cls: "r2do-secret" });
  field.value = value;
  field.readOnly = true;
  field.rows = 4;
  field.setAttr("aria-label", label);
  // Select the whole thing on focus, because the alternative is dragging across 400
  // unbroken characters on a phone. Nothing is copied here — this only spares the user the
  // selection, leaving the copy itself to them.
  field.addEventListener("focus", () => {
    field.select();
  });
  return field;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** Renders a QR code as inline SVG, built through the DOM rather than innerHTML. */
function renderQr(parent: HTMLElement, text: string, pixel = 5): void {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();

  const count = qr.getModuleCount();
  const quiet = 4;
  const side = (count + quiet * 2) * pixel;

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(side));
  svg.setAttribute("height", String(side));
  svg.setAttribute("viewBox", `0 0 ${side} ${side}`);

  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(side));
  bg.setAttribute("height", String(side));
  bg.setAttribute("fill", "#ffffff");
  svg.appendChild(bg);

  // One path beats thousands of <rect> nodes at this module count.
  let d = "";
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (!qr.isDark(row, col)) continue;
      const x = (col + quiet) * pixel;
      const y = (row + quiet) * pixel;
      d += `M${x} ${y}h${pixel}v${pixel}h-${pixel}z`;
    }
  }
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#000000");
  svg.appendChild(path);

  parent.appendChild(svg);
}

/**
 * Raised when a pull would delete or overwrite an unusual share of the vault. Both
 * directions are offered because either side can be the good one: the remote may hold a
 * legitimate cleanup from another device, or it may be the damaged copy. Neither choice
 * destroys anything permanently — the snapshot being replaced stays in the chain.
 */
export class MassChangeModal extends Modal {
  #answered = false;

  constructor(
    app: App,
    private readonly summary: MassChangeSummary,
    private readonly resolve: (d: MassChangeDecision) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, summary } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Large change — which side is right?" });
    contentEl.createEl("p", {
      text:
        `Another device's snapshot would delete ${summary.deletes.length} and overwrite ` +
        `${summary.overwrites.length} of the ${summary.localFileCount} files this device ` +
        `syncs — ${summary.percent}% of the vault, over your ${summary.threshold}% limit.`,
    });

    this.#list("Would be deleted here", summary.deletes);
    this.#list("Would be overwritten here", summary.overwrites);

    contentEl.createEl("p", {
      text:
        "Nothing is lost either way: the snapshot you do not pick stays in the history and " +
        "can be restored from Browse snapshot history.",
    });

    new Setting(contentEl)
      .addButton((b) =>
        markDestructive(b.setButtonText("Apply remote")).onClick(() => this.#answer("apply-remote"))
      )
      .addButton((b) =>
        b
          .setButtonText("Keep local")
          .setCta()
          .onClick(() => this.#answer("keep-local"))
      )
      .addButton((b) => b.setButtonText("Decide later").onClick(() => this.#answer("cancel")));
  }

  #list(title: string, paths: string[]): void {
    if (paths.length === 0) return;
    this.contentEl.createEl("h4", { text: `${title} (${paths.length})` });
    const ul = this.contentEl.createEl("ul");
    for (const p of paths.slice(0, 15)) ul.createEl("li", { text: p });
    if (paths.length > 15) {
      ul.createEl("li", { text: `…and ${paths.length - 15} more` });
    }
  }

  #answer(decision: MassChangeDecision): void {
    this.#answered = true;
    this.resolve(decision);
    this.close();
  }

  onClose(): void {
    // Dismissing the modal is not consent. Anything but an explicit choice defers.
    if (!this.#answered) this.resolve("cancel");
    this.contentEl.empty();
  }
}

/**
 * The user-facing half of head-descent verification: the remote is offering a snapshot whose
 * ancestry this device cannot trace back to what it last synced.
 *
 * Deliberately not phrased as an accusation. Every reason here has an ordinary cause — a
 * rebuilt history, a device away past the retention window — and the same shape as a served
 * rollback, and there is nothing on this device that can tell them apart. So it states what
 * was checked, what that could mean, and lets someone who knows which devices exist decide.
 */
export function continuityBody(summary: ContinuitySummary): string[] {
  const what: Record<ContinuitySummary["reason"], string> = {
    replaced:
      "The remote's history now starts from a snapshot that has no parent, and this device's " +
      "own snapshot is not anywhere in it. That is exactly what \"Rebuild remote history\" on " +
      "another device does — and also what a remote whose history was replaced looks like.",
    empty:
      "The server has no snapshot at all, but this device has synced with this vault before. " +
      "That happens when the server's storage was reset or lost, and also when the address " +
      "now leads to a different, new vault.",
    truncated:
      "The remote's history stops before this device's own snapshot. That is ordinary once a " +
      "device has been away longer than the server keeps history — and also what a remote " +
      "whose history was replaced looks like.",
    limit:
      `The check walked ${summary.walked} snapshots back without finding this device's own ` +
      "and stopped there rather than downloading the rest of the chain.",
    unauthenticated:
      "The trail runs back into a snapshot this device cannot authenticate — an older " +
      "encryption version, or one written under a key this device no longer holds. From " +
      "there on, the link from each snapshot to the one before it is only the server's " +
      "word, so the check stopped rather than finish on it. Ordinary on a vault whose " +
      "history reaches back past an encryption change.",
  };
  return [
    what[summary.reason],
    `Remote head: ${shortSnapshot(summary.head)}. Last synced from this device: ${shortSnapshot(summary.lastHead)}.`,
    summary.reason === "empty"
      ? "Continuing keeps every file on this device. If this device uploads, it fills the " +
        "empty vault again with what it has."
      : "Continuing merges the remote in the ordinary way, and that can change and delete files here. " +
        "You are asked first only when it would delete a large part of the vault, and a file that cannot " +
        "be merged follows your conflict setting.",
    // Never "stopping changes nothing": a pass that applied a verified snapshot and then lost
    // the head race has already written files, and saying otherwise would be a false promise
    // about the very thing the user is being asked to judge.
    summary.alreadyApplied > 0
      ? `Stopping publishes nothing and leaves the remote untouched. It does not undo the ` +
        `${summary.alreadyApplied} file(s) this pass already applied from an earlier snapshot ` +
        `whose history it did confirm. The question comes back on the next sync.`
      : "Stopping leaves both sides exactly as they are, and the question comes back on the " +
        "next sync.",
    summary.reason === "empty"
      ? "If you did not expect this, check the server address before continuing."
      : "If you did not expect this, check Browse snapshot history before continuing.",
  ];
}

export class ContinuityModal extends Modal {
  #answered = false;

  constructor(
    app: App,
    private readonly summary: ContinuitySummary,
    private readonly resolve: (d: ContinuityDecision) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Cannot confirm the remote's history" });
    for (const text of continuityBody(this.summary)) contentEl.createEl("p", { text });

    new Setting(contentEl)
      .addButton((b) => {
        b.setButtonText("Stop for now")
          .setCta()
          .onClick(() => this.#answer("stop"));
      })
      .addButton((b) => {
        markDestructive(b.setButtonText("Merge anyway")).onClick(() => this.#answer("continue"));
      });
  }

  #answer(decision: ContinuityDecision): void {
    this.#answered = true;
    this.resolve(decision);
    this.close();
  }

  onClose(): void {
    // Dismissal is not an answer, and here the safe non-answer is to touch nothing.
    if (!this.#answered) this.resolve("stop");
    this.contentEl.empty();
  }
}

/** Read-only report of what a sync would do right now. */
export class PreviewModal extends Modal {
  constructor(
    app: App,
    private readonly preview: SyncPreview
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, preview } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Sync preview" });
    contentEl.createEl("p", {
      text: `Remote head: ${preview.head === null ? "(empty vault)" : shortSnapshot(preview.head)}. Nothing has been changed.`,
    });

    if (preview.halted) {
      contentEl.createEl("p", { text: `Sync would halt: ${preview.halted}` });
      return;
    }
    if (preview.continuity) {
      // Above the plan, not beside it: everything below assumes this remote is the same
      // history this device has been syncing with, and that is the assumption in question.
      contentEl.createEl("p", {
        text:
          "This pass would stop to ask first: the remote's current snapshot could not be " +
          `traced back to the one this device last synced (${preview.continuity.reason}).`,
      });
    }
    if (preview.guard) {
      contentEl.createEl("p", {
        text:
          `This pass would pause for a decision: ${preview.guard.percent}% of the vault ` +
          `would be deleted or overwritten locally.`,
      });
    }
    if (preview.pull.length === 0 && preview.push.length === 0) {
      contentEl.createEl("p", { text: "Both sides are already in step — nothing to do." });
    }

    this.#section("Would change on this device", preview.pull);
    this.#section("Would be published to the remote", preview.push);

    if (preview.skipped.length > 0) {
      contentEl.createEl("h4", { text: `Skipped (${preview.skipped.length})` });
      const ul = contentEl.createEl("ul");
      for (const s of preview.skipped.slice(0, 20)) {
        ul.createEl("li", { text: `${s.path} — ${s.reason}` });
      }
    }
  }

  #section(title: string, actions: { path: string; action: string }[]): void {
    if (actions.length === 0) return;
    this.contentEl.createEl("h4", { text: `${title} (${actions.length})` });
    const ul = this.contentEl.createEl("ul");
    for (const a of actions.slice(0, 50)) {
      ul.createEl("li", { text: `${a.action}: ${a.path}` });
    }
    if (actions.length > 50) ul.createEl("li", { text: `…and ${actions.length - 50} more` });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Walks the snapshot chain so a past state can be inspected and restored. */
/**
 * What the history windows need to do their job, narrowed to an interface so a test can drive
 * them without a whole plugin behind them. `SyncEngine` supplies all but the last two.
 */
export interface HistoryDeps {
  listHistory(limit: number, opts?: HistoryOptions): Promise<HistoryListing>;
  snapshotFiles(id: string): Promise<Record<string, FileEntry>>;
  inspectRestore(id: string, path: string): Promise<RestoreInspection>;
  restoreFile(
    id: string,
    path: string,
    opts?: { destination?: string; overwrite?: boolean }
  ): Promise<RestoreOutcome>;
  restoreAll(id: string): Promise<{ written: number; removed: number }>;
  /** Whether this device syncs a path, so a restore onto one it does not can say so. */
  syncsPath(path: string): boolean;
  /** Why a destination is closed, so the window asks for another instead of writing into it. */
  restoreDestinationBlock(path: string): string | null;
  /** How many rows to list; each one is a manifest fetch. */
  historyLimit: number;
  /** The unit the window opens in. */
  granularity: HistoryGranularity;
  /** Remembers a granularity the user picked, so the window reopens the way they left it. */
  rememberGranularity(granularity: HistoryGranularity): void;
  /** Publishes a restored vault, so the snapshot the user chose becomes the new head. */
  syncNow(): Promise<void>;
}

/** How many changed paths a history row previews before deferring to the snapshot window. */
const CHANGE_PREVIEW = 5;

/**
 * Local midnight of the day after the one this instant falls in.
 *
 * Built from calendar components rather than by adding 86,400,000 ms, because on a
 * daylight-saving transition a day is not that long: spring forward and the arithmetic lands an
 * hour into the *next* date, autumn back and it stops an hour short of the one the user named.
 * A history range is explicitly a device-local calendar range, so its end has to be one too.
 */
function nextLocalDay(at: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

const UNKNOWN_CHANGES: Record<ChangesUnknown, string> = {
  unreadable: "changes unknown — this snapshot cannot be read with this device's key",
  "parent-unreadable": "changes unknown — the previous snapshot cannot be read with this device's key",
  "parent-missing": "changes unknown — the previous snapshot is no longer retained",
};

/** `+42 -7 lines`, or a byte figure for history committed before counts were recorded. */
function fmtLineChange(c: SnapshotChanges): string | null {
  if (c.files.length > c.linesUnknown) {
    const counted = `+${c.linesAdded} -${c.linesRemoved} lines`;
    return c.linesUnknown === 0 ? counted : `${counted} (${c.linesUnknown} not counted)`;
  }
  // Every changed file was binary, or predates `lines`. Bytes are the honest fallback.
  if (c.bytes === 0) return null;
  return `${fmtBytes(Math.abs(c.bytes))} ${c.bytes < 0 ? "smaller" : "larger"}`;
}

/**
 * How wide an interval a diff covers, when it is wider than one snapshot.
 *
 * Said out loud because the row otherwise reads as "this is what that sync did". Once the
 * snapshots in between have been collected, the comparison is still exact but the steps it
 * passed through are gone — and a reader deciding what to restore needs to know that the
 * intermediate versions no longer exist rather than that nothing happened in them.
 */
function fmtSpan(changes: SnapshotChanges): string | null {
  const spans = changes.spans ?? 1;
  return spans > 1 ? `spans ${spans} syncs` : null;
}

/** One snapshot's change summary as a single line. Never guesses: what it cannot state, it omits. */
export function describeChanges(changes: SnapshotChanges | { unknown: ChangesUnknown }): string {
  if ("unknown" in changes) return UNKNOWN_CHANGES[changes.unknown];
  const span = fmtSpan(changes);
  if (changes.files.length === 0) {
    return span === null ? "no file changes" : `no file changes · ${span}`;
  }
  const counts: string[] = [];
  if (changes.added > 0) counts.push(`${changes.added} added`);
  if (changes.modified > 0) counts.push(`${changes.modified} changed`);
  if (changes.removed > 0) counts.push(`${changes.removed} removed`);
  const parts = [changes.initial ? `${counts.join(", ")} (first snapshot)` : counts.join(", ")];
  const lines = fmtLineChange(changes);
  if (lines !== null) parts.push(lines);
  if (span !== null) parts.push(span);
  return parts.join(" · ");
}

/** One changed file as a line: what happened to it, and by how much. */
export function describeChangedFile(c: SnapshotChange): string {
  const verb = c.kind === "added" ? "added" : c.kind === "removed" ? "removed" : "changed";
  const amount =
    c.lines === null
      ? fmtBytes(Math.abs(c.bytes))
      : `${c.lines >= 0 ? "+" : ""}${c.lines} line${Math.abs(c.lines) === 1 ? "" : "s"}`;
  return `${verb} · ${c.path} · ${amount}`;
}

/** What a grouped row is called: the calendar unit it stands for, in the reader's own locale. */
export function describeGroup(group: SnapshotGroup): string {
  const start = new Date(group.start);
  if (group.granularity === "week") {
    return `Week of ${start.toLocaleDateString(undefined, {
      day: "numeric",
      month: "long",
      year: "numeric",
    })}`;
  }
  return start.toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

/** The devices behind a row, however many committed into it. */
function describeDevices(snap: SnapshotInfo): string {
  const devices = snap.group?.devices ?? [];
  if (devices.length === 0) return snap.device;
  return devices.join(", ");
}

/** A `yyyy-mm-dd` field's value as a local instant, or null when it is empty or nonsense. */
export function parseDateField(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (m === null) return null;
  // Built from local components on purpose: the user typed a day in their own calendar, and
  // `new Date("2026-08-20")` would parse it as UTC midnight and shift it for half the world.
  const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(at.getTime()) ? null : at.getTime();
}

const GRANULARITY_LABELS: Record<HistoryGranularity, string> = {
  sync: "Every sync",
  day: "Day",
  week: "Week",
};

export class HistoryModal extends Modal {
  #granularity: HistoryGranularity;
  #from = "";
  #to = "";
  /** Lower-cased and trimmed, so it is compared the way the paths it is matched against are. */
  #filter = "";
  /** Redrawn on every control change; the controls above it are built once and left alone. */
  #listEl: HTMLElement | null = null;
  /** Guards against a slow listing landing after a newer one the user asked for. */
  #generation = 0;
  /**
   * What the server last answered, kept so filtering redraws the rows already in hand. The
   * filter is a question about this list, not a different one to ask the server.
   */
  #last: { listing: HistoryListing; ranged: boolean } | { error: string } | null = null;

  constructor(
    app: App,
    private readonly deps: HistoryDeps
  ) {
    super(app);
    this.#granularity = deps.granularity;
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Snapshot history" });
    this.#renderControls(contentEl);
    this.#listEl = contentEl.createDiv();
    await this.#fetchList();
  }

  #renderControls(contentEl: HTMLElement): void {
    // A block body, not an expression one: Obsidian's fluent setters return the component,
    // which is structurally thenable and trips the floating-promise lint.
    new Setting(contentEl)
      .setName("Group by")
      .setDesc(
        "A day or a week is one row: its newest snapshot, compared against the one before " +
          "the group. Fewer rows reach much further back, and cost one request each."
      )
      .addDropdown((d) => {
        for (const g of HISTORY_GRANULARITIES) d.addOption(g, GRANULARITY_LABELS[g]);
        d.setValue(this.#granularity);
        d.onChange((value) => {
          if (!isHistoryGranularity(value)) return;
          this.#granularity = value;
          this.deps.rememberGranularity(value);
          void this.#fetchList();
        });
      });

    // Deliberately not remembered: a range is a question being asked now, and restoring last
    // week's on the next opening would silently hide history the user did not mean to hide.
    new Setting(contentEl)
      .setName("Between")
      .setDesc("Optional. Leave both empty for the most recent history.")
      .addText((t) => {
        t.inputEl.type = "date";
        t.setPlaceholder("From");
        t.onChange((value) => {
          this.#setRange("from", value);
        });
      })
      .addText((t) => {
        t.inputEl.type = "date";
        t.setPlaceholder("To");
        t.onChange((value) => {
          this.#setRange("to", value);
        });
      });

    new Setting(contentEl)
      .setName("Changed file")
      .setDesc(
        "Keeps only the rows that changed a file whose path contains this. It searches the " +
          "rows listed below, not the whole history."
      )
      .addText((t) => {
        t.setPlaceholder("Path contains…");
        t.onChange((v) => {
          this.#filter = v.trim().toLowerCase();
          this.#draw();
        });
      });
  }

  /**
   * Takes a date field's new value, and relists only if it changed what the list would be.
   *
   * A field can report every keystroke, and a half-typed date parses to nothing — so without
   * this, typing `2026-08-20` would fire a run of identical unfiltered listings, each one a
   * request, before the one that matters.
   */
  #setRange(which: "from" | "to", value: string): void {
    const before = parseDateField(which === "from" ? this.#from : this.#to);
    if (which === "from") this.#from = value;
    else this.#to = value;
    if (parseDateField(value) === before) return;
    void this.#fetchList();
  }

  /** Asks the server for a listing and draws it. Only the granularity and the dates get here. */
  async #fetchList(): Promise<void> {
    const list = this.#listEl;
    if (list === null) return;
    const generation = ++this.#generation;
    // Dropped before the request, not after: a filter keystroke while this fetch is in flight
    // must keep "Loading…" rather than redraw a listing the controls no longer describe — and
    // a redraw here would detach `status`, leaving a failure with nowhere visible to land.
    this.#last = null;
    list.empty();
    const status = list.createEl("p", { text: "Loading…" });

    const from = parseDateField(this.#from);
    const to = parseDateField(this.#to);
    const opts: HistoryOptions = { changes: true, granularity: this.#granularity };
    if (from !== null) opts.from = from;
    // The field names a day the user wants included, so the range runs to the end of it.
    if (to !== null) opts.to = nextLocalDay(to);

    let listing: HistoryListing;
    try {
      listing = await this.deps.listHistory(this.deps.historyLimit, opts);
    } catch (e) {
      if (generation !== this.#generation) return;
      this.#last = { error: `Could not read history: ${message(e)}` };
      status.setText(`Could not read history: ${message(e)}`);
      return;
    }
    // A slower earlier request landing after a newer one would redraw the list the user just
    // navigated away from, under controls that no longer describe it.
    if (generation !== this.#generation) return;

    this.#last = { listing, ranged: from !== null || to !== null };
    this.#draw();
  }

  /** Draws the last listing under the filter as it stands now. Never asks the server anything. */
  #draw(): void {
    const list = this.#listEl;
    const last = this.#last;
    if (list === null || last === null) return;
    list.empty();
    if ("error" in last) {
      list.createEl("p", { text: last.error });
      return;
    }

    const { listing, ranged } = last;
    const status = list.createEl("p", { text: "" });
    const rows = this.#filter === "" ? listing.rows : this.#matches(listing.rows);

    const incomplete = ranged && listing.more && listing.fallback !== "no-range"
      ? "The search ended before it had covered those dates, so snapshots in that range may exist."
      : null;
    if (listing.rows.length === 0) {
      status.setText(incomplete ?? this.#emptyLine(listing, ranged));
      return;
    }
    const summary = this.#filter === "" ? this.#summaryLine(listing) : this.#filteredLine(listing, rows);
    status.setText(
      incomplete
        ? `The search ended before it had covered all of those dates, so there may be more snapshots in that range. ${summary}`
        : summary
    );

    for (const snap of rows) this.#renderRow(list, snap);

    if (listing.more) {
      list.createEl("p", {
        text:
          "There may be older snapshots past this list. Raise “rows listed in history” in settings, " +
          "or narrow the dates, to reach them.",
      });
    }
  }

  /**
   * What a row lists as changed, or null when that cannot be known — an unreadable snapshot,
   * a diff that could not be computed, or a listing fetched without diffs at all.
   */
  #searchable(snap: SnapshotInfo): SnapshotChanges | null {
    const changes = snap.changes;
    if (!snap.readable || changes === undefined || "unknown" in changes) return null;
    return changes;
  }

  /** Rows that changed a matching path. A row nothing can be told about is not one of them. */
  #matches(rows: SnapshotInfo[]): SnapshotInfo[] {
    return rows.filter((snap) => {
      const changes = this.#searchable(snap);
      if (changes === null) return false;
      return changes.files.some((f) => f.path.toLowerCase().includes(this.#filter));
    });
  }

  /**
   * What a filtered list is, and what it could not look at.
   *
   * A row whose changes are unknown is dropped without being judged: counting it as a
   * non-match would say a file is absent from a snapshot nobody could read.
   */
  #filteredLine(listing: HistoryListing, matched: SnapshotInfo[]): string {
    const unsearchable = listing.rows.filter((snap) => this.#searchable(snap) === null).length;
    // A listing cut short searched only what it holds, so a miss here is not a miss in the vault.
    const scope =
      listing.more || listing.fallback !== undefined
        ? " Only the rows listed here were searched; older snapshots were not."
        : "";
    const unknown =
      unsearchable === 0
        ? ""
        : ` ${unsearchable} row(s) could not be searched — their changes are unknown.`;
    // With unsearchable rows in the list, "no listed row changed it" would judge exactly the
    // rows nobody could read. The claim shrinks to the rows that were actually searched.
    const searched =
      unsearchable === 0
        ? `listed row(s)`
        : `row(s) that could be searched`;
    const head =
      matched.length === 0
        ? `${unsearchable === 0 ? "No listed row" : "None of the rows that could be searched"} ` +
          `changed a file whose path contains “${this.#filter}”.`
        : `${matched.length} of ${listing.rows.length - unsearchable} ${searched} changed a ` +
          `file whose path contains “${this.#filter}”.`;
    const note = this.#fallbackNote(listing);
    return head + scope + unknown + (note === null ? "" : ` ${note}`);
  }

  /** Why a listing came back with nothing, distinguishing the reasons rather than guessing. */
  #emptyLine(listing: HistoryListing, ranged: boolean): string {
    // "Nothing in that range" is a claim about the vault. It cannot be made when the dates were
    // never actually searched — only the most recent syncs were, and the range may be older.
    if (listing.fallback === "no-range") {
      return (
        "This vault's history index cannot be read, so dates could not be searched. None of " +
        "the most recent syncs fall in that range; older ones were not looked at."
      );
    }
    if (ranged) return "No snapshots in that range.";
    // Snapshots exist, but not enough of the chain was reachable to complete a single bucket —
    // a bucket is only shown once its older edge is known. Rare, and never "this vault is new".
    if (listing.more) {
      return (
        `There is history here, but this window could not reach far enough back to complete a ` +
        `whole ${listing.granularity}. Switch to “Every sync” to see it.`
      );
    }
    return "The remote has no snapshots yet.";
  }

  /** What the list is, including anything it could not do. Never silently a different thing. */
  #summaryLine(listing: HistoryListing): string {
    const unit =
      listing.granularity === "sync"
        ? "Newest first, with what each sync changed."
        : `Newest first, one row per ${listing.granularity}, with what each one changed.`;
    const retention =
      " Older snapshots are removed by the server's retention policy, so this list can be " +
      "shorter than the vault's full history.";
    const note = this.#fallbackNote(listing);
    return note === null ? unit + retention : `${unit} ${note}${retention}`;
  }

  /**
   * What the listing could not do, said the same way whether or not a filter is on. Filtering
   * must not swallow this: rows drawn flat under a Day/Week control, or dates that were never
   * searched, need explaining exactly as much once a filter narrows them.
   */
  #fallbackNote(listing: HistoryListing): string | null {
    if (listing.fallback === "no-range") {
      return (
        "This vault's history index cannot be read, so dates could not be searched: " +
        "only the most recent syncs were looked at, and anything older than those is not shown " +
        "whether or not it falls in the range."
      );
    }
    if (listing.fallback === "no-index") {
      return (
        "Grouping needs the server's history index, which this vault has not finished " +
        "building, so every sync is listed instead."
      );
    }
    if (listing.fallback === "no-cursor") {
      return "This server is too old to page further back, so the list stops at its first page.";
    }
    return null;
  }

  #renderRow(list: HTMLElement, snap: SnapshotInfo): void {
    const name =
      snap.group === undefined
        ? `${new Date(snap.createdAt).toLocaleString()} — ${snap.device}`
        : `${describeGroup(snap.group)} — ${describeDevices(snap)}`;
    const summary = snap.changes === undefined ? null : describeChanges(snap.changes);
    const setting = new Setting(list)
      .setName(name)
      .setDesc(
        snap.readable
          ? `${summary ?? `${snap.fileCount} file(s)`} · ${snap.fileCount} file(s) total · ${shortSnapshot(snap.id)}`
          : `written under another key or encryption mode, so it cannot be opened here · ${shortSnapshot(snap.id)}`
      );
    if (!snap.readable) return;
    setting.addButton((b) => {
      b.setButtonText("Browse").onClick(() => {
        this.close();
        new SnapshotModal(this.app, this.deps, snap).open();
      });
    });

    // The changed paths themselves, capped: the whole point is seeing what moved without
    // opening anything, but a window of forty rows cannot carry forty full file lists.
    const changes = snap.changes;
    if (changes === undefined || "unknown" in changes || changes.files.length === 0) return;
    const files = list.createDiv();
    for (const change of this.#previewOrder(changes.files).slice(0, CHANGE_PREVIEW)) {
      files.createEl("p", { text: describeChangedFile(change) });
    }
    if (changes.files.length > CHANGE_PREVIEW) {
      files.createEl("p", {
        text: `…and ${changes.files.length - CHANGE_PREVIEW} more — Browse to see them all.`,
      });
    }
  }

  /**
   * Under a filter, the matching paths lead. The preview is capped, so otherwise a row could
   * be listed for a file the cap hides, leaving nothing on screen to explain why it is there.
   */
  #previewOrder(files: SnapshotChange[]): SnapshotChange[] {
    if (this.#filter === "") return files;
    const hit = (f: SnapshotChange): boolean => f.path.toLowerCase().includes(this.#filter);
    return [...files.filter(hit), ...files.filter((f) => !hit(f))];
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** One snapshot's contents, with per-file and whole-vault restore. */
export class SnapshotModal extends Modal {
  /** Ranked most recently edited first, which is the order the file list is read in. */
  #files: Array<{ path: string; entry: FileEntry }> = [];
  #filter = "";
  #listEl: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly deps: HistoryDeps,
    private readonly snap: SnapshotInfo
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Snapshot contents" });
    contentEl.createEl("p", {
      text: `${new Date(this.snap.createdAt).toLocaleString()} — ${this.snap.device} — ${shortSnapshot(this.snap.id)}`,
    });

    try {
      const files = await this.deps.snapshotFiles(this.snap.id);
      this.#files = Object.entries(files)
        .map(([path, entry]) => ({ path, entry }))
        // "What did I touch recently" is the question someone browsing history has; a path
        // sort answers a different one. Ties break on path so the order is stable.
        .sort((a, b) => b.entry.mtime - a.entry.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    } catch (e) {
      contentEl.createEl("p", { text: `Could not read this snapshot: ${message(e)}` });
      return;
    }

    const changes = this.snap.changes;
    if (changes !== undefined && !("unknown" in changes) && changes.files.length > 0) {
      contentEl.createEl("h3", { text: `Changed in this snapshot (${changes.files.length})` });
      for (const change of changes.files) {
        contentEl.createEl("p", { text: describeChangedFile(change) });
      }
    }

    new Setting(contentEl)
      .setName("Restore the whole vault to this snapshot")
      .setDesc(
        "Writes every file below and removes synced files this snapshot does not have. " +
          "Files whose current version was published stay recoverable from the history; " +
          "edits this device has never synced would be lost."
      )
      .addButton((b) =>
        markDestructive(b.setButtonText("Restore all")).onClick(() => this.#confirmRestoreAll())
      );

    new Setting(contentEl).setName("Filter").addText((t) =>
      t.setPlaceholder("Path contains…").onChange((v) => {
        this.#filter = v.trim().toLowerCase();
        this.#renderList();
      })
    );

    this.#listEl = contentEl.createDiv();
    this.#renderList();
  }

  #renderList(): void {
    const list = this.#listEl;
    if (!list) return;
    list.empty();

    const matches = this.#files.filter((f) => f.path.toLowerCase().includes(this.#filter));
    list.createEl("p", {
      text: `${matches.length} of ${this.#files.length} file(s), most recently edited first`,
    });

    for (const { path, entry } of matches.slice(0, 100)) {
      new Setting(list)
        .setName(path)
        .setDesc(`edited ${new Date(entry.mtime).toLocaleString()} · ${fmtBytes(entry.size)}`)
        .addButton((b) => b.setButtonText("Restore").onClick(() => this.#restore(path)));
    }
    if (matches.length > 100) {
      list.createEl("p", { text: `…and ${matches.length - 100} more. Narrow the filter to see them.` });
    }
  }

  /**
   * Restoring never overwrites the live file by accident.
   *
   * Content already identical is a no-op worth saying out loud; a free path is written in
   * place, because there is nothing there to protect; anything else is the user's decision to
   * make, with what is at stake spelled out first.
   */
  async #restore(path: string): Promise<void> {
    let seen: RestoreInspection;
    try {
      seen = await this.deps.inspectRestore(this.snap.id, path);
    } catch (e) {
      new Notice(`Could not restore ${path}: ${message(e)}`, 10_000);
      return;
    }
    if (seen.current === "identical") {
      new Notice(`${path} is already identical to this snapshot — nothing to restore`);
      return;
    }
    // A snapshot can hold a file whose own path is a closed destination. Nothing is there to
    // preserve, but writing in place is refused — so the window has to ask where to put it
    // rather than hand back a throw the user cannot act on.
    const blocked = this.deps.restoreDestinationBlock(path);
    if (seen.current === "absent" && blocked === null) {
      // Bound to "nothing was there", so a file that appears in the meantime is not clobbered
      // by a decision taken before it existed.
      await this.#run(path, { expectedHash: seen.currentHash });
      return;
    }
    new RestoreDestinationModal(this.app, {
      path,
      inspection: seen,
      blocked,
      onRestore: (choice) => this.#run(path, choice),
    }).open();
  }

  async #run(
    path: string,
    choice: { destination?: string; overwrite?: boolean; expectedHash?: string | null }
  ): Promise<void> {
    try {
      const out = await this.deps.restoreFile(this.snap.id, path, choice);
      // A restore no longer asks the sync policy for permission, so the policy has to be
      // reported instead: a file written onto a path this device does not scan is never
      // published, and "Restored" alone would let the user assume it now is.
      const local = out.kind !== "identical" && !this.deps.syncsPath(out.path);
      new Notice(describeRestore(out) + (local ? unsyncedPathNote(out.path) : ""), local ? 10_000 : undefined);
    } catch (e) {
      new Notice(`Could not restore ${path}: ${message(e)}`, 10_000);
    }
  }

  #confirmRestoreAll(): void {
    new ConfirmModal(this.app, {
      title: "Restore the whole vault?",
      body: [
        `Every file this device syncs will be made to match snapshot ${shortSnapshot(this.snap.id)}. Files ` +
          `added since then will be moved to the trash.`,
        `Anything whose current version was published stays in the snapshot history and can ` +
          `be restored the same way. Edits made since the last sync have never left this ` +
          `device, and this will overwrite them. Sync first if you want them kept.`,
      ],
      phrase: "RESTORE",
      onConfirm: async () => {
        const notice = new Notice("Restoring…", 0);
        try {
          const { written, removed } = await this.deps.restoreAll(this.snap.id);
          new Notice(`Restored ${written} file(s), removed ${removed}. Syncing to publish it.`);
          this.close();
          await this.deps.syncNow();
        } catch (e) {
          new Notice(`Restore failed: ${message(e)}`, 10_000);
        } finally {
          notice.hide();
        }
      },
    }).open();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/**
 * What replacing a file costs, said the same way wherever it is said.
 *
 * Never promises the version being replaced is recoverable. Matching this device's last synced
 * state does not prove any *retained* snapshot still references those bytes — the device may
 * have been offline past the retention window, or the chain rerooted — and a safety claim that
 * turns out to be false is what motivates an irreversible overwrite.
 */
export function unsyncedWarning(unsyncedEdits: boolean): string {
  return unsyncedEdits
    ? "That version has edits this device has never synced — it exists nowhere else, and " +
        "replacing it would destroy it."
    : "That version matches what this device last synced. Whether the remote still keeps a " +
        "snapshot holding it depends on the retention window, so replacing it may still be " +
        "permanent.";
}

/**
 * The caveat on a restore that landed somewhere this device does not sync.
 *
 * Said plainly rather than dressed as a warning: the write succeeded and the file is there. What
 * the user cannot know without being told is that nothing will ever publish it, so it will not
 * appear on another device and will not survive a fresh install of the vault.
 */
export function unsyncedPathNote(path: string): string {
  return (
    ` — but this device does not sync ${path}, so the file stays on this device only and is ` +
    `never published.`
  );
}

/** What a finished restore did, in the words the user needs to find the file afterwards. */
export function describeRestore(out: RestoreOutcome): string {
  switch (out.kind) {
    case "identical":
      return `${out.path} already holds exactly that content — nothing was written`;
    case "written":
      return `Restored ${out.path}`;
    case "replaced":
      return `Replaced ${out.path} with the snapshot's version`;
    case "copied":
      return `${out.requested} already held different content, so the snapshot's version was saved as ${out.path}`;
  }
}

/**
 * Where a restored file should go, when something different is already at its original path.
 *
 * The default is a copy, because the alternative destroys work: the live file may hold edits
 * that were never synced, and this window is the only place that difference is visible. The
 * overwrite is still offered — it is a legitimate thing to want — but it is the second button
 * and it says what it costs.
 */
export class RestoreDestinationModal extends Modal {
  constructor(
    app: App,
    private readonly opts: {
      path: string;
      inspection: RestoreInspection;
      /** Why the original path cannot be written to, when that is why this window is open. */
      blocked?: string | null;
      onRestore: (choice: {
        destination?: string;
        overwrite?: boolean;
        expectedHash?: string | null;
      }) => void | Promise<void>;
    }
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    const { path, inspection } = this.opts;
    contentEl.empty();
    contentEl.createEl("h2", { text: `Restore ${path}` });
    const blocked = this.opts.blocked ?? null;
    if (blocked !== null) {
      // Not "a different version is here" — nothing may be written here at all, whatever is or
      // is not on disk. Saying which it is decides whether the overwrite button makes sense.
      contentEl.createEl("p", { text: `${path} cannot be written to: ${blocked}.` });
      contentEl.createEl("p", { text: "Choose somewhere else to put the restored copy." });
    } else {
      contentEl.createEl("p", {
        text: `A different version of this file is at ${path} right now.`,
      });
      contentEl.createEl("p", { text: unsyncedWarning(inspection.unsyncedEdits) });
    }

    let destination = inspection.suggestion;
    new Setting(contentEl)
      .setName("Save the restored copy as")
      .setDesc("Anywhere in the vault. A name already taken by different content gets numbered.")
      .addText((t) =>
        t.setValue(destination).onChange((v) => {
          destination = v.trim();
        })
      );

    new Setting(contentEl)
      .addButton((b) =>
        b
          .setButtonText("Save a copy")
          .setCta()
          .onClick(async () => {
            if (destination === "") {
              new Notice("Give the restored copy a path");
              return;
            }
            this.close();
            await this.opts.onRestore({ destination });
          })
      )
      .addButton((b) => {
        // Replacing the file in place is precisely what a closed destination forbids, so the
        // button is not offered at all rather than offered and then refused by the engine.
        if (blocked !== null) {
          b.setButtonText("Replace current file").setDisabled(true);
          return;
        }
        markDestructive(b.setButtonText("Replace current file")).onClick(() => {
          // Asked a second time because this is the one button here that destroys
          // something: the copy path invents a new file, this one overwrites a note whose
          // current contents may never have been synced anywhere. The window it sits in was
          // raised by the restore, not chosen — so reaching it is not the same as meaning
          // it. No typed phrase: this is one file, not the whole vault.
          new ConfirmModal(this.app, {
            title: "Replace the current file?",
            body: [
              `${this.opts.path} will be overwritten with the version from this snapshot. ` +
                "What is there now is replaced, not moved aside.",
              unsyncedWarning(inspection.unsyncedEdits),
            ],
            confirmText: "Replace it",
            cancelText: "Keep what is there",
            onConfirm: async () => {
              this.close();
              // The version the paragraphs above described, not whatever is there by the
              // time this write lands. The engine refuses the write if they differ.
              await this.opts.onRestore({
                overwrite: true,
                expectedHash: inspection.currentHash,
              });
            },
          }).open();
        });
      })
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Typed confirmation for the handful of actions that rewrite a lot of state at once. */
function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * What actually happened to each unmergeable pair, with the facts needed to judge it:
 * which side holds the real path now, when each side was last edited and how big it is,
 * and where the losing version went (a parked copy, or discarded by an overwrite mode).
 */
/**
 * The conflict view: what disagreed, and what to do about it.
 *
 * A pass has already parked the losing version, so every choice offered here is reversible right
 * up to the moment it is taken and nothing is lost by looking first. "Which of these did I write
 * last" is the question a user actually has, so the newer side is marked — but the four buttons
 * stay in one order whichever side that is. A row whose buttons move between entries is a row
 * where the click that was aimed at one choice lands on another.
 */
export class ConflictReportModal extends Modal {
  /** Its own list: resolving one removes it here, and the plugin keeps its own record. */
  #conflicts: ConflictInfo[];
  /** One resolution at a time. A second click on a button mid-write resolves nothing twice. */
  #busy = false;
  /**
   * Every choice button currently on screen, rebuilt by each `#render()`.
   *
   * A resolution moves files that the *other* rows describe, so accepting one click has to
   * take all of them out of service — not just the four in the row that was pressed.
   */
  #choiceButtons: Array<{ setDisabled(v: boolean): unknown }> = [];

  constructor(
    app: App,
    conflicts: readonly ConflictInfo[],
    private readonly actions: {
      readText: (path: string) => Promise<string | null>;
      resolve: (
        info: ConflictInfo,
        choice: ConflictChoice,
        hooks?: ExclusiveHooks
      ) => Promise<void>;
    } | null = null,
    /**
     * Which of the pairs' files are on disk right now. Empty means "not checked", which is
     * how the preview call site and older tests get every button — the window must not
     * disable everything just because nobody looked.
     */
    private readonly present: ReadonlySet<string> = new Set()
  ) {
    super(app);
    this.#conflicts = [...conflicts];
  }

  /** Null when the check was never run, so "unknown" and "missing" stay different answers. */
  #blocked(c: ConflictInfo, choice: ConflictChoice): string | null {
    return this.present.size === 0 ? null : choiceBlockedReason(c, choice, this.present);
  }

  onOpen(): void {
    this.#render();
  }

  #render(): void {
    const { contentEl } = this;
    contentEl.empty();
    // The old buttons are gone with the DOM; keeping references would disable nothing.
    this.#choiceButtons = [];
    const outstanding = this.#conflicts;
    contentEl.createEl("h2", {
      text: `${outstanding.length} conflict${outstanding.length === 1 ? "" : "s"}`,
    });
    if (outstanding.length === 0) {
      contentEl.createEl("p", { text: "All resolved." });
      new Setting(contentEl).addButton((b) =>
        b.setButtonText("Close").setCta().onClick(() => this.close())
      );
      return;
    }
    contentEl.createEl("p", {
      text:
        outstanding.every((c) => isResolvable(c))
          ? "Both sides changed these files in ways that could not be merged. Both versions " +
            "are on disk; pick one, or combine them into a single file to sort out by hand."
          : "Both sides changed these files in ways that could not be merged. Where both " +
            "versions are on this device you can pick one, or combine them into a single " +
            "file; each entry says what it has.",
    });

    // One conflict is a row's worth of work, so the batch only earns its space past that.
    if (this.actions !== null && outstanding.length >= 2) this.#renderBatch(contentEl, outstanding);

    const now = Date.now();
    for (const c of outstanding) {
      const box = contentEl.createDiv({ cls: "r2do-conflict" });
      box.createEl("h4", { text: c.path });
      const newer = latestSide(c);
      const side = (label: string, s: { mtime: number; size: number }, mine: boolean) =>
        `${label}${(mine ? "mine" : "theirs") === newer ? " — LATEST" : ""}: edited ` +
        `${new Date(s.mtime).toLocaleString()} (${relativeTime(s.mtime, now)}), ${fmtBytes(s.size)}`;
      const list = box.createEl("ul");
      list.createEl("li", { text: side("This device", c.ours, true) });
      list.createEl("li", { text: side("Other device", c.theirs, false) });

      const blocked = unresolvableReason(c);
      if (blocked !== null) {
        list.createEl("li", { text: blocked });
        continue;
      }
      // Which file holds which version, said plainly: an attachment that lost the path keeps
      // THIS device's version in the copy, and a user about to delete one deserves to know.
      const sides = conflictSides(c);
      list.createEl("li", { text: `This device's version is in: ${sides.mine}` });
      list.createEl("li", { text: `The other device's version is in: ${sides.theirs}` });
      // Named explicitly, because the buttons below go quiet on the strength of it and a
      // disabled button with no stated reason reads as a broken window.
      const gone = this.present.size === 0 ? [] : missingSides(c, this.present);
      if (gone.length > 0) {
        list.createEl("li", {
          text:
            `No longer in the vault: ${gone.join(", ")}. Only the choices that do not need ` +
            "it are still available.",
        });
      }
      if (this.actions === null) continue;
      this.#renderDiff(box, c);
      this.#renderChoices(box, c, newer);
    }

    new Setting(contentEl).addButton((b) =>
      b.setButtonText("Close").onClick(() => this.close())
    );
  }

  /** Loads and draws the diff after the row, so the modal opens immediately either way. */
  #renderDiff(box: HTMLElement, c: ConflictInfo): void {
    const holder = box.createDiv({ cls: "r2do-diff" });
    holder.createEl("p", { text: "Loading the difference..." });
    void (async () => {
      // By side, not by position: the canonical path holds THEIRS whenever an attachment
      // conflict resolved to last-writer-wins, and a diff drawn the other way round labels
      // every line with the wrong device.
      const sides = conflictSides(c);
      const mine = await this.actions!.readText(sides.mine);
      const theirs = await this.actions!.readText(sides.theirs);
      holder.empty();
      if (mine === null || theirs === null) {
        holder.createEl("p", {
          text: "These versions are not both text, so there is no line-by-line difference to show.",
        });
        return;
      }
      const diff = conflictDiff(mine, theirs);
      if (diff === null) {
        holder.createEl("p", { text: "These versions are too large to compare line by line." });
        return;
      }
      const pre = holder.createEl("pre", { cls: "r2do-diff-body" });
      for (const row of diff.rows) {
        const mark = row.kind === "ours" ? "-" : row.kind === "theirs" ? "+" : " ";
        pre.createDiv({
          text: `${mark} ${row.text}`,
          cls: `r2do-diff-${row.kind}`,
        });
      }
      if (diff.truncated > 0) {
        holder.createEl("p", { text: `... ${diff.truncated} more differing lines not shown.` });
      }
    })();
  }

  #renderChoices(box: HTMLElement, c: ConflictInfo, newer: "mine" | "theirs"): void {
    const row = new Setting(box).setName("Keep");
    const button = (text: string, choice: ConflictChoice, latest: boolean) =>
      row.addButton((b) => {
        const blocked = this.#blocked(c, choice);
        if (blocked !== null) b.setDisabled(true).setTooltip(blocked);
        this.#choiceButtons.push(b);
        b.setButtonText(text).onClick(async () => {
          // Belt and braces: the button is disabled, and the fake used in tests still fires
          // a disabled button's handler. A click that cannot succeed must not half-run.
          if (blocked !== null) return;
          // A resolution is several file operations; a second click landing between them
          // resolves an already-resolved pair and reports a failure for work that succeeded.
          if (this.#busy) return;
          this.#busy = true;
          // Synchronously, in the same tick as the click: the wait can be a whole sync pass
          // plus its retry backoff, and a window that looks identical before and after the
          // press is how a working button gets reported as dead.
          for (const other of this.#choiceButtons) other.setDisabled(true);
          b.setButtonText(RESOLVING_LABEL);
          try {
            await this.actions!.resolve(c, choice, {
              // Block bodies: a `Setting`/`ButtonComponent` is structurally thenable, so
              // returning one from a void callback trips the promise lint.
              onQueued: () => {
                b.setButtonText(QUEUED_LABEL);
              },
              onStart: () => {
                b.setButtonText(RESOLVING_LABEL);
              },
            });
            new Notice(`R2DO Sync: ${c.path} resolved`);
            this.#conflicts = this.#conflicts.filter((other) => other !== c);
            this.#render();
          } catch (e) {
            new Notice(`R2DO Sync could not resolve ${c.path}: ${message(e)}`, 10_000);
            // Rebuilt rather than re-enabled one by one: `#render` is what decides which
            // choices are possible at all, and a failure must not resurrect an impossible one.
            this.#render();
          } finally {
            this.#busy = false;
          }
        });
        // A highlight, not a position: the four choices sit in the same places on every row,
        // so pressing one is muscle memory rather than a re-read of which side is which.
        if (latest) b.setClass("r2do-newer");
      });

    button("This device", "keep-mine", newer === "mine");
    button("Other device", "keep-theirs", newer === "theirs");
    button("Both files", "keep-both", false);
    button("Combine into one", "combine", false);
  }

  /**
   * The same three choices, applied to the whole list.
   *
   * The eligible set is fixed when the row is drawn, which is also what the confirmation lists:
   * a batch has to say up front exactly which files it is about, and a set recomputed later
   * would not be the set the user agreed to.
   */
  #renderBatch(container: HTMLElement, outstanding: readonly ConflictInfo[]): void {
    const row = new Setting(container).setName("Resolve all");
    const button = (text: string, choice: ConflictChoice, confirm: BatchConfirm | null) =>
      row.addButton((b) => {
        // `isResolvable` as well as `#blocked`: the disk check may never have run, and a pair
        // whose loser an overwrite mode discarded offers no row buttons either.
        const targets = outstanding.filter(
          (c) => isResolvable(c) && this.#blocked(c, choice) === null
        );
        if (targets.length === 0) {
          b.setDisabled(true).setTooltip(
            "Nothing in this list can be resolved that way at the moment."
          );
        }
        this.#choiceButtons.push(b);
        b.setButtonText(text).onClick(async () => {
          // The fake used in tests fires a disabled button's handler, and a batch that cannot
          // touch anything must not report having resolved nothing.
          if (targets.length === 0) return;
          if (this.#busy) return;
          if (confirm === null) {
            await this.#runBatch(b, choice, targets);
            return;
          }
          // Nothing is disabled and nothing is claimed yet: the window has to come back intact
          // if this is refused, so `#busy` is taken inside `#runBatch` and only on approval.
          new ConfirmModal(this.app, {
            title: confirm.title,
            body: confirm.body,
            list: targets.map((c) => c.path),
            confirmText: "Resolve all",
            onConfirm: () => this.#runBatch(b, choice, targets),
          }).open();
        });
      });

    button("All this device", "keep-mine", {
      title: "Keep this device's version of every conflict?",
      body: [
        "Every conflict listed here is resolved with the version from this device. The other " +
          "device's version of each one is deleted from the vault.",
        "Those versions stay in snapshot history until it is collected, but nothing is undone " +
          "for you.",
      ],
    });
    button("All other device", "keep-theirs", {
      title: "Keep the other device's version of every conflict?",
      body: [
        "Every conflict listed here is resolved with the version from the other device. This " +
          "device's version of each one is deleted from the vault.",
        "An edit made here that was never synced exists nowhere else, so it cannot be brought " +
          "back from history.",
      ],
    });
    button("All keep both", "keep-both", null);
  }

  /**
   * Runs one choice across the list, one conflict at a time.
   *
   * Sequential on purpose: each resolution queues on the plugin's exclusive lane anyway, and a
   * failure part-way has to leave the conflicts it did not reach exactly as they were. A single
   * failure is counted and the loop carries on — stopping would make one gone file the reason
   * the other eleven stayed listed.
   */
  async #runBatch(
    pressed: ButtonComponent,
    choice: ConflictChoice,
    targets: readonly ConflictInfo[]
  ): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    // Synchronously, in the same tick as the click that got here: the first resolution can wait
    // on a whole sync pass, and a window unchanged after a press reads as a dead button.
    for (const other of this.#choiceButtons) other.setDisabled(true);
    const skipped = this.#conflicts.length - targets.length;
    let resolved = 0;
    let failed = 0;
    let firstFailure: string | null = null;
    try {
      let attempt = 0;
      for (const c of targets) {
        attempt += 1;
        pressed.setButtonText(`Resolving ${attempt}/${targets.length}…`);
        try {
          await this.actions!.resolve(c, choice);
          this.#conflicts = this.#conflicts.filter((other) => other !== c);
          resolved += 1;
        } catch (e) {
          failed += 1;
          firstFailure ??= message(e);
        }
      }
      const parts = [`${resolved} resolved`];
      if (skipped > 0) parts.push(`${skipped} skipped`);
      if (failed > 0) parts.push(`${failed} failed`);
      new Notice(
        `R2DO Sync: ${parts.join(", ")}.` +
          (firstFailure === null ? "" : ` First failure: ${firstFailure}`),
        failed > 0 || skipped > 0 ? 10_000 : 8000
      );
    } finally {
      this.#busy = false;
      // Rebuilt rather than re-enabled: `#render` is what decides which choices are possible at
      // all, and the ones that just succeeded are gone from the list.
      this.#render();
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** What a batch that deletes one side's files has to say before it runs. */
interface BatchConfirm {
  title: string;
  body: readonly string[];
}

/** Same cap as the sync preview: past this a dialog is a wall of text nobody reads. */
const CONFIRM_LIST_MAX = 50;

export class ConfirmModal extends Modal {
  /** So `onCancel` fires exactly once, whether the user cancels or dismisses the window. */
  #settled = false;

  constructor(
    app: App,
    private readonly opts: {
      title: string;
      /** One paragraph, or several — a wall of text is a dialog nobody reads. */
      body: string | readonly string[];
      /**
       * Paths the confirmation is *about*, listed under the body. A count alone is not
       * something anyone can check, and this dialog is where a wrong entry has to be caught.
       */
      list?: readonly string[];
      /** When set, the phrase must be typed. Absent: a plain second-confirm button. */
      phrase?: string;
      confirmText?: string;
      cancelText?: string;
      onConfirm: () => void | Promise<void>;
      onCancel?: () => void;
    }
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, opts } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: opts.title });
    for (const paragraph of typeof opts.body === "string" ? [opts.body] : opts.body) {
      contentEl.createEl("p", { text: paragraph });
    }
    if (opts.list !== undefined && opts.list.length > 0) {
      const ul = contentEl.createEl("ul");
      for (const item of opts.list.slice(0, CONFIRM_LIST_MAX)) ul.createEl("li", { text: item });
      if (opts.list.length > CONFIRM_LIST_MAX) {
        ul.createEl("li", { text: `…and ${opts.list.length - CONFIRM_LIST_MAX} more` });
      }
    }

    const phrase = opts.phrase;
    let typed = "";
    let confirm: { setDisabled(v: boolean): unknown } | null = null;

    if (phrase !== undefined) {
      new Setting(contentEl)
        .setName(`Type ${phrase} to continue`)
        .addText((t) =>
          t.onChange((v) => {
            typed = v.trim();
            confirm?.setDisabled(typed !== phrase);
          })
        );
    }

    new Setting(contentEl)
      .addButton((b) => {
        confirm = b;
        markDestructive(b.setButtonText(opts.confirmText ?? "Confirm"))
          .setDisabled(phrase !== undefined)
          .onClick(async () => {
            if (phrase !== undefined && typed !== phrase) return;
            this.#settled = true;
            this.close();
            await opts.onConfirm();
          });
      })
      .addButton((b) => b.setButtonText(opts.cancelText ?? "Cancel").onClick(() => this.close()));
  }

  onClose(): void {
    // Dismissing the window is a refusal, not silence: a caller awaiting an answer would
    // otherwise hang forever, and a control reset by onCancel would keep the wrong value.
    if (!this.#settled) {
      this.#settled = true;
      this.opts.onCancel?.();
    }
    this.contentEl.empty();
  }
}

/**
 * Shows a generated/derived key exactly when it must be backed up. Closing the modal is
 * allowed, but it grants nothing: the engine remains disabled until “I saved it” succeeds.
 */
export class BackupKeyModal extends Modal {
  constructor(
    app: App,
    private readonly opts: {
      key: string;
      /** A new key for a vault that goes on with its present mode until this is confirmed. */
      change?: boolean;
      onSaved: () => Promise<void>;
      onClose: () => void;
    }
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Back up the vault master key" });
    contentEl.createEl("p", {
      text:
        `This key is the only way to recover ${this.opts.change ? "snapshots encrypted with it" : "encrypted snapshots"}. Save it in a password ` +
        "manager now. " +
        (this.opts.change
          ? "Nothing changes until you confirm the backup. If you close this window, the " +
            "vault stays as it is and this key is not used."
          : "Sync remains disabled until you confirm the backup."),
    });
    secretField(contentEl, this.opts.key, "Vault master key");

    new Setting(contentEl)
      .addButton((button) =>
        button
          .setButtonText("I saved it")
          .setCta()
          .onClick(async () => {
            button.setDisabled(true);
            try {
              await this.opts.onSaved();
              this.close();
            } catch (error) {
              button.setDisabled(false);
              new Notice(`Could not finish the encryption change: ${message(error)}`, 0);
            }
          })
      );
  }

  onClose(): void {
    // Merely dismissing the window is never equivalent to acknowledging a backup.
    this.opts.onClose();
    this.contentEl.empty();
  }
}

/** Derives once, then hands only the derived key to the normal backup/migration gate. */
export class PassphraseKeyModal extends Modal {
  #passphrase = "";
  #confirmation = "";
  #salt: string;

  constructor(
    app: App,
    private readonly opts: {
      initialSalt: string;
      onDerived: (key: string, vaultSalt: string) => void;
    }
  ) {
    super(app);
    this.#salt = opts.initialSalt;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Derive a key from a passphrase" });
    contentEl.createEl("p", {
      text:
        "Anyone with a copy of the bucket can try guesses offline. Use a long, unique " +
        "passphrase; a weak one defeats end-to-end encryption. A random key remains safer.",
    });
    new Setting(contentEl).setName("Passphrase").addText((text) => {
      text.inputEl.type = "password";
      text.onChange((value) => (this.#passphrase = value));
    });
    new Setting(contentEl).setName("Confirm passphrase").addText((text) => {
      text.inputEl.type = "password";
      text.onChange((value) => (this.#confirmation = value));
    });
    new Setting(contentEl)
      .setName("Vault salt")
      .setDesc("Public vault-wide value. Copy it with the derived key for manual recovery.")
      .addText((text) => text.setValue(this.#salt).onChange((value) => (this.#salt = value.trim())));

    new Setting(contentEl)
      .addButton((button) =>
        button
          .setButtonText("Derive key")
          .setCta()
          .onClick(async () => {
            if (this.#passphrase === "") {
              new Notice("Passphrase must not be empty", 10_000);
              return;
            }
            if (this.#passphrase !== this.#confirmation) {
              new Notice("Passphrases do not match", 10_000);
              return;
            }
            button.setDisabled(true);
            try {
              parseVaultSalt(this.#salt);
              const derived = await deriveMasterKeyFromPassphrase(this.#passphrase, this.#salt);
              const salt = this.#salt;
              this.#passphrase = "";
              this.#confirmation = "";
              this.close();
              this.opts.onDerived(derived, salt);
            } catch (error) {
              button.setDisabled(false);
              new Notice(`Could not derive the key: ${message(error)}`, 10_000);
            }
          })
      )
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()));
  }

  onClose(): void {
    this.#passphrase = "";
    this.#confirmation = "";
    this.contentEl.empty();
  }
}

/**
 * Hands this device's credentials to a new one, as a scannable code or as a copyable link.
 *
 * The link is not a convenience duplicate of the QR. Scanning is what delivers the payload,
 * so a QR-only export can only reach devices that can point a camera at this screen: desktop
 * to desktop had no route at all, and the "copy the setup link" the docs told people to use
 * only existed when a phone scanner mis-routed `obsidian://` into a browser — a failure path
 * dressed up as a feature.
 */
export class DeviceSetupModal extends Modal {
  #name = "phone";
  #token: string;
  /** The token is read here and the address and key at export, so all must be of one vault. */
  readonly #held: ConnectionHold;

  constructor(
    app: App,
    private readonly plugin: LogSyncPlugin
  ) {
    super(app);
    this.#held = new ConnectionHold(plugin);
    // Default to sharing this device's token: the server uses tokens only to authenticate,
    // so one shared token works everywhere and rotation is mint-new + revoke-old. A
    // A separately named access token is the opt-in for individually locking out a lost device.
    this.#token = plugin.settings.accessToken;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Set up another device" });
    contentEl.createEl("p", {
      text:
        "Both the code and the link carry the server URL and the vault access token" +
        `${this.plugin.encryptionEnabled ? ", and the master key" : ""}. ` +
        "Scan the code from a phone; copy the link for a device that cannot " +
        "scan one, such as a second computer. Give the new device its own name — that is " +
        "how conflict copies say where they came from.",
    });

    // Three containers up front so the export can sit between the fields and the buttons and
    // still be reachable from the fields' change handlers, which is what lets an edited field
    // discard it. A code left on screen after the name or token changed describes a payload
    // the page no longer shows, and the next scan hands over the stale one.
    const fields = contentEl.createDiv();
    const out = contentEl.createDiv();
    const actions = contentEl.createDiv();

    new Setting(fields)
      .setName("New device name")
      .addText((t) =>
        t.setValue(this.#name).onChange((v) => {
          this.#name = v.trim();
          out.empty();
        })
      );

    new Setting(fields)
      .setName("Token")
      .setDesc(
        "Sharing this device's token is fine. To be able to lock out ONE device later " +
          "(a phone that might get lost), mint it a token of its own with " +
          "scripts/access-token.mjs --name phone and paste that here instead."
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(this.#token).onChange((v) => {
          this.#token = v.trim();
          out.empty();
        });
      });

    new Setting(actions)
      .addButton((b) =>
        b
          .setButtonText("Show QR")
          .setCta()
          .onClick(() => this.#render(out))
      )
      .addButton((b) => {
        b.setButtonText("Show setup link").onClick(() => {
          this.#showLink(out);
        });
      });
  }

  /**
   * The payload both exports share, or null with the reason said out loud. Building it in one
   * place is what keeps the link and the code from ever describing different vaults.
   */
  #payload(): SetupPayload | null {
    if (!this.#held.check()) {
      this.close();
      return null;
    }
    if (!this.plugin.settings.serverUrl) {
      new Notice("Set the server URL in settings first");
      return null;
    }
    if (!this.#token) {
      new Notice("No token to share — set the access token in settings first");
      return null;
    }
    if (this.plugin.encryptionEnabled && this.plugin.keyFromAnotherEndpoint) {
      new Notice("This device has not synced with this server yet, so its master key may belong to another vault. Sync once, then try again.", 10_000);
      return null;
    }
    // Handing the key to a second device is not a backup, and it must not be able to pass
    // for one. Without this the acknowledgement is laundered away by transit: this device
    // exports a key it never saved, `applySetup` records it as backed up on the recipient,
    // and the invariant the gate exists for — one durable copy exists somewhere — is gone.
    if (this.plugin.encryptionEnabled && !this.plugin.settings.masterKeyBackedUp) {
      new Notice(
        "Back up the vault master key before sharing it. Sending it to another device is " +
          "not a backup — both could be lost. Finish the key backup in settings first.",
        10_000
      );
      return null;
    }

    const common = {
      v: 2 as const,
      url: this.plugin.settings.serverUrl,
      name: this.#name || "device",
      token: this.#token,
    };
    const payload: SetupPayload = this.plugin.encryptionEnabled
      ? {
          ...common,
          mode: "encrypted",
          key: this.plugin.settings.masterKey.trim(),
          vaultSalt: this.plugin.settings.vaultSalt,
        }
      : { ...common, mode: "plaintext" };

    // Prove the receiving side will accept this before promising the user it is usable.
    // Running the real parser rather than re-checking the fields here is what stops export
    // and import from ever drifting apart, and it names the offending field for free — the
    // alternative is a failure that surfaces on the *other* device, minutes later.
    try {
      decodeSetupPayload(encodeSetupPayload(payload));
    } catch (error) {
      new Notice(
        `This device cannot produce a usable setup link yet: ${message(error)}. Finish ` +
          "setting it up — or fix its settings — and try again.",
        0
      );
      return null;
    }
    return payload;
  }

  #warn(out: HTMLElement, medium: string): void {
    out.createEl("p", {
      text: this.plugin.encryptionEnabled
        ? `This ${medium} contains the access token AND the vault master key. Anyone who gets it gains full access — give it only to your own device.`
        : `This ${medium} contains the access token. Anyone who gets it can write to your vault.`,
    });
  }

  #render(out: HTMLElement): void {
    out.empty();
    const payload = this.#payload();
    if (payload === null) return;

    const uri = encodeSetupUri(payload);
    this.#warn(out, "QR");
    renderQr(out, uri);
    out.createEl("p", {
      text: "On the other device: open the camera app, scan, and confirm when Obsidian opens.",
    });
    // The same payload in a form a camera is not needed for. A code drawn without the link
    // beside it left "copy the link" as an invisible second step behind another button — and
    // a phone scanner that opens obsidian:// in a browser makes the link the only way through.
    this.#linkField(out, uri);
  }

  #showLink(out: HTMLElement): void {
    out.empty();
    const payload = this.#payload();
    if (payload === null) return;

    const uri = encodeSetupUri(payload);
    this.#warn(out, "link");
    this.#linkField(out, uri);
    out.createEl("p", {
      text:
        "Copy the link above, then on the other device: Settings → R2DO Sync → " +
        "Apply a setup link, and paste it in. Clear your clipboard afterwards.",
    });
  }

  /**
   * The link itself, on screen and selectable, under a heading that says what it is.
   *
   * The row is placed before the box so the box is never an unlabelled mystery. There is no
   * copy button: a secret that only ever exists on the clipboard cannot be checked, cannot be
   * read out, and is gone the moment anything else is copied — and reaching for the clipboard
   * API is what would make this plugin ask for a permission it does not need.
   */
  #linkField(out: HTMLElement, uri: string): void {
    new Setting(out)
      .setName("Setup link")
      .setDesc(
        "The same thing the code carries, as text — for a device with no camera, or a scanner " +
          "that opens the link in a browser instead of Obsidian. Copy it and paste it into " +
          "the other device with \"Apply a setup link\"."
      );
    secretField(out, uri, "Setup link");
  }

  onClose(): void {
    // Drop the secrets from memory along with the rendered code.
    this.#token = "";
    this.contentEl.empty();
  }
}

/** Mobile side of QR setup: confirm before overwriting settings. */
export class ApplySetupModal extends Modal {
  /** The window says what the link replaces; an answer to that covers nothing else. */
  readonly #held: ConnectionHold;

  constructor(
    app: App,
    private readonly plugin: LogSyncPlugin,
    private readonly payload: SetupPayload
  ) {
    super(app);
    this.#held = new ConnectionHold(plugin);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Apply R2DO Sync setup?" });
    contentEl.createEl("p", { text: `Server: ${this.payload.url}` });
    contentEl.createEl("p", { text: `Device name: ${this.payload.name}` });
    contentEl.createEl("p", {
      text: this.payload.mode === "encrypted"
        ? "Includes a vault master key (end-to-end encryption on)."
        : "No master key included — the vault will sync unencrypted.",
    });

    // Repointing a working device at a different vault is the one case where this dialog is
    // consequential, and a flat "replaces the current server, token and key" reads identically
    // on a device that has none. Name both ends so the difference is on the page.
    const current = this.plugin.settings.serverUrl.trim();
    const moving = current !== "" && endpointIdentity(current) !== endpointIdentity(this.payload.url);
    contentEl.createEl("p", {
      text: moving
        ? `This device currently syncs with ${current}. Applying this link points it at ` +
          `${this.payload.url} instead — a different vault, holding different files.`
        : "This replaces the current server, token and key on this device.",
    });
    if (moving) {
      contentEl.createEl("p", {
        text:
          "Nothing local is deleted now, and the next pass asks before it reconciles this " +
          "vault against the new server for the first time.",
      });
    }

    new Setting(contentEl)
      .addButton((b) =>
        b
          .setButtonText("Apply")
          .setCta()
          .onClick(async () => {
            this.close();
            if (!this.#held.check()) return;
            try {
              await this.plugin.applySetup(this.payload);
            } catch (error) {
              // The window is already gone, so an unhandled rejection here is silence: the
              // device looks configured and is not. `applySetup` catches its own connection
              // test, which is the tell that failures were meant to be visible.
              new Notice(`R2DO Sync could not apply the setup link: ${message(error)}`, 0);
            }
          })
      )
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/**
 * The way onto a phone when the camera hands the QR to a browser instead of Obsidian.
 *
 * The scanned-link path relies on the OS routing `obsidian://` to the app, and plenty of
 * scanners simply do not. Without a paste route, a phone in that situation has no way to be
 * set up at all except retyping a 64-character token and a master key by hand — which is
 * exactly the silent-misconfiguration risk the QR exists to remove.
 */
export class PasteSetupModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: LogSyncPlugin
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Apply a setup link" });
    contentEl.createEl("p", {
      text:
        "On the configured device use \"Set up another device\" → \"Show setup link\", copy " +
        "what it shows, then paste it here. It carries the server URL, the access token and " +
        "the master key, so treat it like a password and clear your clipboard afterwards.",
    });

    let text = "";
    new Setting(contentEl).setName("Setup link").addTextArea((t) => {
      t.setPlaceholder(`obsidian://${SETUP_ACTION}?d=…`).onChange((v) => {
        text = v;
      });
    });

    // Styled as an error, because a page that looks identical whether or not it just refused
    // something has not told the user anything.
    const error = contentEl.createEl("p", { text: "", cls: "r2do-error" });
    const fail = (said: string) => error.setText(said);

    const advance = (): void => {
      try {
        // Parse before closing: an unusable paste must say why, in place, rather
        // than dismissing the dialog and leaving the device unconfigured.
        const payload = parseSetupText(text);
        this.close();
        new ApplySetupModal(this.app, this.plugin, payload).open();
      } catch (e) {
        fail(`Cannot use that link: ${message(e)}`);
      }
    };

    new Setting(contentEl)
      // No "paste from clipboard" button: reading the clipboard is a permission this plugin
      // otherwise never needs, and on the platforms where it is granted at all it is granted
      // by a prompt that says nothing useful. The user pastes into the field themselves.
      .addButton((b) => b.setButtonText("Continue").setCta().onClick(advance))
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

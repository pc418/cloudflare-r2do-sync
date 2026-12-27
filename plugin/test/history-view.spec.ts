import { describe, expect, it, beforeEach } from "vitest";
import {
  HistoryModal,
  RestoreDestinationModal,
  SnapshotModal,
  describeChanges,
  describeRestore,
  type HistoryDeps,
} from "../src/main";
import { App, Modal, Notice, Setting, type FakeElement } from "./obsidian-fake";
import type {
  HistoryListing,
  RestoreInspection,
  RestoreOutcome,
  SnapshotChanges,
  SnapshotInfo,
} from "../src/sync";
import type { HistoryGranularity } from "../src/history-groups";
import type { FileEntry } from "../src/types";

// Vitest aliases "obsidian" to the fake at runtime; tsc still sees the real types. Bridge here.
function contentOf(modal: object): FakeElement {
  return (modal as { contentEl: FakeElement }).contentEl;
}

/** The window's controls sit in the same render log as its rows; these are the controls. */
const CONTROLS = new Set(["Group by", "Between", "Changed file"]);

function rowsOf(modal: object): Setting[] {
  return contentOf(modal).log.rows.filter((r) => !CONTROLS.has(r.rendered.name));
}

/**
 * Rows drawn since a mark taken from `rowsMark`. The list is a nested div, so emptying it to
 * redraw does not clear the render log — every redraw appends, and only the tail is on screen.
 */
function rowsMark(modal: object): number {
  return contentOf(modal).log.rows.length;
}

function rowsSince(modal: object, mark: number): Setting[] {
  return contentOf(modal)
    .log.rows.slice(mark)
    .filter((r) => !CONTROLS.has(r.rendered.name));
}

function controlOf(modal: object, name: string): Setting {
  const row = contentOf(modal).log.rows.find((r) => r.rendered.name === name);
  if (row === undefined) throw new Error(`no control named ${name}`);
  return row;
}

/** The fake records whether a window is still up; the real `Modal` type does not expose it. */
function isOpen(modal: object): boolean {
  return (modal as { opened: boolean }).opened;
}

/** Let the modals' awaited loads finish before anything is asserted about what they drew. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

function entry(over: Partial<FileEntry> = {}): FileEntry {
  return { h: "a".repeat(64), size: 100, mtime: 1_754_000_000_000, ...over };
}

function snapshot(over: Partial<SnapshotInfo> = {}): SnapshotInfo {
  return {
    id: "01SNAP",
    parent: "01PARENT",
    device: "laptop",
    createdAt: "2026-08-05T10:00:00.000Z",
    fileCount: 3,
    readable: true,
    ...over,
  };
}

/** A snapshot that changed exactly these paths; the totals are whatever makes them consistent. */
function changedFiles(paths: string[]): SnapshotChanges {
  return {
    files: paths.map((path) => ({ path, kind: "modified", bytes: 10, lines: 2 })),
    added: 0,
    removed: 0,
    modified: paths.length,
    bytes: 10 * paths.length,
    linesAdded: 2 * paths.length,
    linesRemoved: 0,
    linesUnknown: 0,
    initial: false,
  };
}

/** The ordinary listing shape: these rows, nothing older, nothing the engine could not do. */
function listing(rows: SnapshotInfo[], over: Partial<HistoryListing> = {}): HistoryListing {
  return { rows, granularity: "sync", more: false, ...over };
}

interface Calls {
  restore: Array<{ path: string; opts: { destination?: string; overwrite?: boolean } | undefined }>;
  restoreAll: string[];
  syncs: number;
  granularity: HistoryGranularity[];
}

function deps(
  over: Partial<HistoryDeps> = {},
  calls: Calls = { restore: [], restoreAll: [], syncs: 0, granularity: [] }
): HistoryDeps & { calls: Calls } {
  return {
    calls,
    historyLimit: 40,
    granularity: "sync",
    rememberGranularity: (g) => {
      calls.granularity.push(g);
    },
    listHistory: async () => listing([]),
    syncsPath: () => true,
    restoreDestinationBlock: () => null,
    snapshotFiles: async () => ({}),
    inspectRestore: async () => ({
      entry: entry(),
      currentHash: null,
      current: "absent",
      unsyncedEdits: false,
      suggestion: "Note (restored 2026-08-05).md",
    }),
    restoreFile: async (_id, path, opts): Promise<RestoreOutcome> => {
      calls.restore.push({ path, opts });
      return { kind: "written", path, requested: path };
    },
    restoreAll: async (id) => {
      calls.restoreAll.push(id);
      return { written: 2, removed: 1 };
    },
    syncNow: async () => {
      calls.syncs++;
    },
    ...over,
  };
}

beforeEach(() => {
  Notice.shown.length = 0;
  Modal.shown.length = 0;
});

describe("the history window", () => {
  it("asks for diffs, and lists what each snapshot changed", async () => {
    const asked: Array<{ limit: number; changes: boolean; granularity?: HistoryGranularity }> = [];
    const modal = new HistoryModal(
      new App() as never,
      deps({
        historyLimit: 12,
        listHistory: async (limit, opts) => {
          asked.push({ limit, changes: opts?.changes === true, granularity: opts?.granularity });
          return listing([
            snapshot({
              changes: {
                files: [
                  { path: "b.md", kind: "added", bytes: 10, lines: 3 },
                  { path: "a.md", kind: "modified", bytes: 20, lines: 5 },
                  { path: "c.md", kind: "removed", bytes: -4, lines: -1 },
                ],
                added: 1,
                modified: 1,
                removed: 1,
                bytes: 26,
                linesAdded: 8,
                linesRemoved: 1,
                linesUnknown: 0,
                initial: false,
              },
            }),
          ]);
        },
      })
    );
    modal.open();
    await settle();

    expect(asked).toEqual([{ limit: 12, changes: true, granularity: "sync" }]);
    const texts = contentOf(modal).texts();
    // The changed paths are on the page without opening anything.
    expect(texts).toContain("added · b.md · +3 lines");
    expect(texts).toContain("changed · a.md · +5 lines");
    expect(texts).toContain("removed · c.md · -1 line");
    expect(rowsOf(modal)[0].rendered.desc).toContain("1 added, 1 changed, 1 removed");
    expect(rowsOf(modal)[0].rendered.desc).toContain("+8 -1 lines");
  });

  it("caps the preview and says how many it is holding back", async () => {
    const files = Array.from({ length: 9 }, (_, i) => ({
      path: `n${i}.md`,
      kind: "modified" as const,
      bytes: 1,
      lines: 1,
    }));
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () => listing([
          snapshot({
            changes: {
              files,
              added: 0,
              modified: 9,
              removed: 0,
              bytes: 9,
              linesAdded: 9,
              linesRemoved: 0,
              linesUnknown: 0,
              initial: false,
            },
          }),
        ]),
      })
    );
    modal.open();
    await settle();

    const texts = contentOf(modal).texts();
    expect(texts.filter((t) => t.startsWith("changed · n"))).toHaveLength(5);
    expect(texts).toContain("…and 4 more — Browse to see them all.");
  });

  it("says changes are unknown rather than drawing an empty list", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () => listing([
          snapshot({ changes: { unknown: "parent-missing" } }),
          snapshot({ id: "01OLD", changes: { unknown: "parent-unreadable" } }),
        ]),
      })
    );
    modal.open();
    await settle();

    expect(rowsOf(modal)[0].rendered.desc).toContain("no longer retained");
    expect(rowsOf(modal)[1].rendered.desc).toContain("cannot be read with this device's key");
    // Crucially, neither claims nothing changed.
    expect(contentOf(modal).texts().join(" ")).not.toContain("no file changes");
  });

  it("opens the window in the remembered unit, and asks for that unit", async () => {
    const asked: Array<HistoryGranularity | undefined> = [];
    const modal = new HistoryModal(
      new App() as never,
      deps({
        granularity: "day",
        listHistory: async (_limit, opts) => {
          asked.push(opts?.granularity);
          return listing([], { granularity: "day" });
        },
      })
    );
    modal.open();
    await settle();

    expect(asked).toEqual(["day"]);
    expect(controlOf(modal, "Group by").dropdowns[0].getValue()).toBe("day");
  });

  it("relists in the unit the user picks, and remembers it", async () => {
    const asked: Array<HistoryGranularity | undefined> = [];
    const calls: Calls = { restore: [], restoreAll: [], syncs: 0, granularity: [] };
    const modal = new HistoryModal(
      new App() as never,
      deps(
        {
          listHistory: async (_limit, opts) => {
            asked.push(opts?.granularity);
            return listing([snapshot()], { granularity: opts?.granularity ?? "sync" });
          },
        },
        calls
      )
    );
    modal.open();
    await settle();

    controlOf(modal, "Group by").dropdowns[0].change("week");
    await settle();

    expect(asked).toEqual(["sync", "week"]);
    // Remembered, so the window reopens the way it was left rather than resetting each time.
    expect(calls.granularity).toEqual(["week"]);
  });

  it("turns the typed dates into a range that includes the day named as its end", async () => {
    const asked: Array<{ from?: number; to?: number }> = [];
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async (_limit, opts) => {
          asked.push({ from: opts?.from, to: opts?.to });
          return listing([snapshot()]);
        },
      })
    );
    modal.open();
    await settle();

    const between = controlOf(modal, "Between");
    between.texts[0].change("2026-08-10");
    await settle();
    between.texts[1].change("2026-08-12");
    await settle();

    // Local components, not `Date.parse` of the string: a UTC reading would shift the day for
    // half the world. And "to the 12th" has to include the 12th, so the range ends at its close.
    expect(asked.at(-1)).toEqual({
      from: new Date(2026, 7, 10).getTime(),
      to: new Date(2026, 7, 13).getTime(),
    });
  });

  it("does not relist while a date is still half-typed", async () => {
    let calls = 0;
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () => {
          calls++;
          return listing([snapshot()]);
        },
      })
    );
    modal.open();
    await settle();
    expect(calls).toBe(1);

    const between = controlOf(modal, "Between");
    // A date field can report every keystroke, and a half-typed date parses to nothing.
    for (const partial of ["2", "20", "202", "2026", "2026-0"]) {
      between.texts[0].change(partial);
      await settle();
    }
    expect(calls).toBe(1);

    between.texts[0].change("2026-08-10");
    await settle();
    expect(calls).toBe(2);
  });

  it("ends a range at the next local midnight, not 24 hours later", async () => {
    const asked: Array<{ from?: number; to?: number }> = [];
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async (_limit, opts) => {
          asked.push({ from: opts?.from, to: opts?.to });
          return listing([snapshot()]);
        },
      })
    );
    modal.open();
    await settle();

    // Every date in a year, so whichever days this machine's zone shifts its clock on are
    // covered. Adding 86,400,000 ms lands an hour into the next date in spring and an hour
    // short of the named one in autumn; the range's end has to be a calendar boundary.
    for (let day = 0; day < 365; day++) {
      const d = new Date(2026, 0, 1 + day);
      const field = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      controlOf(modal, "Between").texts[1].change(field);
      await settle();
      const expected = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      expect(asked.at(-1)!.to, field).toBe(expected);
    }
  });

  it("names a grouped row by its bucket and the devices that committed into it", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({
        granularity: "day",
        listHistory: async () =>
          listing(
            [
              snapshot({
                group: {
                  granularity: "day",
                  start: new Date(2026, 7, 20).getTime(),
                  syncs: 4,
                  devices: ["phone", "laptop"],
                },
              }),
            ],
            { granularity: "day" }
          ),
      })
    );
    modal.open();
    await settle();

    const name = rowsOf(modal)[0].rendered.name;
    expect(name).toContain("2026");
    expect(name).toContain("phone, laptop");
  });

  it("does not promise older snapshots when history may be incomplete", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({ listHistory: async () => listing([snapshot()], { more: true }) })
    );
    modal.open();
    await settle();

    expect(contentOf(modal).texts().join(" ")).toContain("There may be older snapshots past this list.");
  });

  it("says why the rows are not grouped when the server could not answer the chain", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({
        granularity: "day",
        listHistory: async () =>
          listing([snapshot()], { granularity: "sync", fallback: "no-index" }),
      })
    );
    modal.open();
    await settle();

    // Serving flat rows under a "grouped by day" control, silently, would misdescribe the list.
    expect(contentOf(modal).texts().join(" ")).toContain("history index");
  });

  it("says the server is too old to page rather than implying the list is all there is", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({
        granularity: "day",
        listHistory: async () =>
          listing([snapshot()], { granularity: "day", fallback: "no-cursor" }),
      })
    );
    modal.open();
    await settle();

    expect(contentOf(modal).texts().join(" ")).toContain("too old to page");
  });

  it("does not call a vault new when it could not complete a single bucket", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({
        granularity: "day",
        listHistory: async () => listing([], { granularity: "day", more: true }),
      })
    );
    modal.open();
    await settle();

    const texts = contentOf(modal).texts().join(" ");
    expect(texts).toContain("could not reach far enough back");
    // The one thing it must never say: that the remote holds nothing.
    expect(texts).not.toContain("no snapshots yet");
  });

  it.each(["empty", "partial", "no-cursor", "no-range"])("reports an unfinished date search (%s)", async kind => {
    const modal = new HistoryModal(new App() as never, deps({
      listHistory: async (_, opts) => opts?.from === undefined ? listing([snapshot()]) :
        listing(kind === "partial" ? [snapshot()] : [], {
          more: true, fallback: kind === "no-cursor" || kind === "no-range" ? kind : undefined,
        }),
    }));
    modal.open();
    await settle();
    controlOf(modal, "Between").texts[0].change("2026-01-01");
    await settle();
    const text = contentOf(modal).texts().join(" ");
    const incomplete = kind === "partial"
      ? "The search ended before it had covered all of those dates, so there may be more snapshots in that range."
      : "The search ended before it had covered those dates, so snapshots in that range may exist.";
    expect(text).not.toContain("No snapshots in that range");
    if (kind === "no-range") {
      expect(text).toContain("history index cannot be read");
      expect(text).not.toContain(incomplete);
    } else {
      expect(text).toContain(incomplete);
    }
  });

  it("says a range is empty rather than falling back to the newest history", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({ listHistory: async () => listing([]) })
    );
    modal.open();
    await settle();

    controlOf(modal, "Between").texts[0].change("2030-01-01");
    await settle();

    const texts = contentOf(modal).texts().join(" ");
    expect(texts).toContain("No snapshots in that range");
    expect(texts).not.toContain("no snapshots yet");
  });

  it("greps the listed rows by changed filename without asking the server again", async () => {
    let calls = 0;
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () => {
          calls++;
          return listing([
            snapshot({ id: "01A", device: "laptop", changes: changedFiles(["Recipes/soup.md"]) }),
            snapshot({ id: "01B", device: "phone", changes: changedFiles(["Journal/2026.md"]) }),
          ]);
        },
      })
    );
    modal.open();
    await settle();
    expect(rowsOf(modal)).toHaveLength(2);

    const mark = rowsMark(modal);
    // The padding and the capitals are the typist's; neither is part of any path.
    controlOf(modal, "Changed file").texts[0].change("  ReCiPeS  ");
    await settle();

    const names = rowsSince(modal, mark).map((r) => r.rendered.name);
    expect(names).toHaveLength(1);
    expect(names[0]).toContain("laptop");
    // Filtering is a question about the rows already in hand, never a second request.
    expect(calls).toBe(1);
  });

  it("clears the filter back to the full list without a new fetch", async () => {
    let calls = 0;
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () => {
          calls++;
          return listing([
            snapshot({ id: "01A", device: "laptop", changes: changedFiles(["Recipes/soup.md"]) }),
            snapshot({ id: "01B", device: "phone", changes: changedFiles(["Journal/2026.md"]) }),
          ]);
        },
      })
    );
    modal.open();
    await settle();

    const filter = controlOf(modal, "Changed file").texts[0];
    filter.change("recipes");
    await settle();

    const mark = rowsMark(modal);
    filter.change("");
    await settle();

    expect(rowsSince(modal, mark)).toHaveLength(2);
    expect(calls).toBe(1);
  });

  it("does not claim an unsearchable row did not match", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () =>
          listing([
            snapshot({ id: "01A", device: "laptop", changes: changedFiles(["Recipes/soup.md"]) }),
            snapshot({ id: "01B", device: "phone", changes: { unknown: "parent-missing" } }),
          ]),
      })
    );
    modal.open();
    await settle();

    const mark = rowsMark(modal);
    controlOf(modal, "Changed file").texts[0].change("recipes");
    await settle();

    const names = rowsSince(modal, mark).map((r) => r.rendered.name);
    expect(names).toHaveLength(1);
    expect(names[0]).toContain("laptop");
    // Dropping the row is fine; letting it read as a row that held no such file is not.
    expect(contentOf(modal).texts().join(" ")).toContain("1 row(s) could not be searched");
  });

  it("surfaces the matching file in the preview past the cap", async () => {
    const paths = ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md", "Recipes/soup.md"];
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () => listing([snapshot({ changes: changedFiles(paths) })]),
      })
    );
    modal.open();
    await settle();
    // Seventh of seven, well past the preview cap: unfiltered, it is not on screen.
    expect(contentOf(modal).texts().join(" ")).not.toContain("Recipes/soup.md");

    controlOf(modal, "Changed file").texts[0].change("recipes");
    await settle();

    const texts = contentOf(modal).texts().join(" ");
    // The file the row was kept for has to be the one the row shows.
    expect(texts).toContain("Recipes/soup.md");
    expect(texts).toContain("…and 2 more");
  });

  it("says no listed rows matched rather than that the vault has none", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () =>
          listing([snapshot({ changes: changedFiles(["Journal/2026.md"]) })], { more: true }),
      })
    );
    modal.open();
    await settle();

    controlOf(modal, "Changed file").texts[0].change("recipes");
    await settle();

    const texts = contentOf(modal).texts().join(" ");
    expect(texts).toContain("No listed row changed a file");
    // A miss in a list cut short is not a miss in the vault, and must not read as one.
    expect(texts).toContain("Only the rows listed here were searched");
    expect(texts).not.toContain("no snapshots");
  });

  it("keeps the filter across a granularity change", async () => {
    let calls = 0;
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async (_limit, opts) => {
          calls++;
          const granularity = opts?.granularity ?? "sync";
          return listing(
            [
              snapshot({ id: "01A", device: "laptop", changes: changedFiles(["Recipes/soup.md"]) }),
              snapshot({ id: "01B", device: "phone", changes: changedFiles(["Journal/2026.md"]) }),
            ],
            { granularity }
          );
        },
      })
    );
    modal.open();
    await settle();

    controlOf(modal, "Changed file").texts[0].change("recipes");
    await settle();

    const mark = rowsMark(modal);
    controlOf(modal, "Group by").dropdowns[0].change("week");
    await settle();

    expect(calls).toBe(2);
    const names = rowsSince(modal, mark).map((r) => r.rendered.name);
    expect(names).toHaveLength(1);
    expect(names[0]).toContain("laptop");
  });

  // The cache is dropped when a fetch starts: a keystroke mid-fetch redrawing the previous
  // listing would show rows the controls no longer describe, and detach the element the
  // fetch's failure would land on — stale rows shown, error invisible.
  it("holds the loading state instead of redrawing rows the controls no longer describe", async () => {
    let calls = 0;
    let reject: (e: Error) => void = () => {};
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () => {
          calls++;
          if (calls === 1) {
            return listing([snapshot({ changes: changedFiles(["Recipes/soup.md"]) })]);
          }
          return await new Promise<HistoryListing>((_resolve, rej) => {
            reject = rej;
          });
        },
      })
    );
    modal.open();
    await settle();

    const mark = rowsMark(modal);
    controlOf(modal, "Group by").dropdowns[0].change("week");
    await settle();
    controlOf(modal, "Changed file").texts[0].change("recipes");
    await settle();

    expect(rowsSince(modal, mark)).toHaveLength(0);
    expect(contentOf(modal).texts().join(" ")).toContain("Loading…");

    reject(new Error("offline"));
    await settle();
    expect(contentOf(modal).texts().join(" ")).toContain("Could not read history: offline");
  });

  it("keeps saying why the rows are not grouped while a filter is on", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () =>
          listing([snapshot({ changes: changedFiles(["Recipes/soup.md"]) })], {
            fallback: "no-index",
          }),
      })
    );
    modal.open();
    await settle();

    controlOf(modal, "Changed file").texts[0].change("recipes");
    await settle();

    // Flat sync rows under a Day/Week control still need their explanation; a filter narrows
    // the rows, not the listing's confession of what it could not do.
    expect(contentOf(modal).texts().join(" ")).toContain("Grouping needs the server's history index");
  });

  it("does not judge unsearchable rows when nothing searchable matched", async () => {
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () =>
          listing([
            snapshot({ id: "01A", changes: changedFiles(["Journal/2026.md"]) }),
            snapshot({ id: "01B", device: "phone", changes: { unknown: "parent-missing" } }),
          ]),
      })
    );
    modal.open();
    await settle();

    controlOf(modal, "Changed file").texts[0].change("recipes");
    await settle();

    const texts = contentOf(modal).texts().join(" ");
    // "No listed row changed it" would judge exactly the row nobody could read.
    expect(texts).toContain("None of the rows that could be searched");
    expect(texts).not.toContain("No listed row");
    expect(texts).toContain("1 row(s) could not be searched");
  });

  it("asks where to put a file whose own path may not be written to", async () => {
    const calls: Calls = { restore: [], restoreAll: [], syncs: 0, granularity: [] };
    const modal = new SnapshotModal(new App() as never, deps({
      snapshotFiles: async () => ({ ".obsidian/plugins/obsidian-log-sync/data.json": entry() }),
      inspectRestore: async () => ({
        entry: entry(),
        currentHash: null,
        current: "absent",
        unsyncedEdits: false,
        suggestion: "data (restored 2026-08-05).json",
      }),
      restoreDestinationBlock: () => "that is this plugin's own folder",
    }, calls), snapshot());
    modal.open();
    await settle();

    rowsOf(modal).flatMap((r) => r.buttons).find((b) => b.text === "Restore")!.click();
    await settle();

    // Nothing is on disk, so the old path wrote straight in and surfaced a throw the user could
    // do nothing about. The bytes are meant to stay recoverable, so it has to ask instead.
    const opened = Modal.shown.at(-1)!;
    expect(opened).toBeInstanceOf(RestoreDestinationModal);
    const texts = contentOf(opened).texts().join(" ");
    expect(texts).toContain("cannot be written to");
    expect(calls.restore).toEqual([]);

    // And the one button that would write in place is not on offer.
    const replace = contentOf(opened).log.rows.flatMap((r) => r.buttons).find((b) => b.text === "Replace current file");
    expect(replace?.disabled).toBe(true);
  });

  it("warns that a restored file on an unsynced path is never published", async () => {
    const snap = snapshot();
    const modal = new SnapshotModal(new App() as never, deps({
      snapshotFiles: async () => ({ ".obsidian/app.json": entry() }),
      inspectRestore: async () => ({
        entry: entry(),
        currentHash: null,
        current: "absent",
        unsyncedEdits: false,
        suggestion: ".obsidian/app.json",
      }),
      restoreFile: async () => ({ kind: "written", path: ".obsidian/app.json", requested: ".obsidian/app.json" }),
      syncsPath: () => false,
    }), snap);
    modal.open();
    await settle();

    const restore = rowsOf(modal).flatMap((r) => r.buttons).find((b) => b.text === "Restore");
    restore!.click();
    await settle();

    // The write succeeded, and saying only "Restored" would let the user believe the file is
    // now safe on every device. It is on this one, and nowhere else, ever.
    const said = Notice.shown.at(-1)!;
    expect(said).toContain("Restored");
    expect(said).toContain("does not sync");
  });

  it("does not add the unsynced caveat to an ordinary restore", async () => {
    const snap = snapshot();
    const modal = new SnapshotModal(new App() as never, deps({
      snapshotFiles: async () => ({ "a.md": entry() }),
      inspectRestore: async () => ({
        entry: entry(),
        currentHash: null,
        current: "absent",
        unsyncedEdits: false,
        suggestion: "a.md",
      }),
      restoreFile: async () => ({ kind: "written", path: "a.md", requested: "a.md" }),
      syncsPath: () => true,
    }), snap);
    modal.open();
    await settle();

    rowsOf(modal).flatMap((r) => r.buttons).find((b) => b.text === "Restore")!.click();
    await settle();

    expect(Notice.shown.at(-1)!).not.toContain("does not sync");
  });

  it("opens the snapshot window with the diff it already has", async () => {
    const snap = snapshot({
      changes: {
        files: [{ path: "a.md", kind: "modified", bytes: 5, lines: 2 }],
        added: 0,
        modified: 1,
        removed: 0,
        bytes: 5,
        linesAdded: 2,
        linesRemoved: 0,
        linesUnknown: 0,
        initial: false,
      },
    });
    const modal = new HistoryModal(
      new App() as never,
      deps({
        listHistory: async () => listing([snap]),
        snapshotFiles: async () => ({ "a.md": entry() }),
      })
    );
    modal.open();
    await settle();

    rowsOf(modal)[0].buttons[0].click();
    await settle();

    const opened = Modal.shown.at(-1)!;
    expect(opened).toBeInstanceOf(SnapshotModal);
    expect(contentOf(opened).texts()).toContain("Changed in this snapshot (1)");
  });
});

describe("describeChanges", () => {
  const base = {
    files: [],
    added: 0,
    modified: 0,
    removed: 0,
    bytes: 0,
    linesAdded: 0,
    linesRemoved: 0,
    linesUnknown: 0,
    initial: false,
  };

  it("distinguishes 'nothing changed' from 'we cannot tell'", () => {
    expect(describeChanges({ ...base })).toBe("no file changes");
    expect(describeChanges({ unknown: "unreadable" })).toMatch(/unknown/);
  });

  it("falls back to bytes when no changed file carries a line count", () => {
    const out = describeChanges({
      ...base,
      files: [{ path: "a.png", kind: "added", bytes: 2048, lines: null }],
      added: 1,
      bytes: 2048,
      linesUnknown: 1,
    });
    expect(out).toContain("2.0 KB larger");
    expect(out).not.toContain("lines");
  });

  it("counts what it can and says how much it could not", () => {
    const out = describeChanges({
      ...base,
      files: [
        { path: "a.md", kind: "modified", bytes: 5, lines: 4 },
        { path: "b.png", kind: "added", bytes: 90, lines: null },
      ],
      added: 1,
      modified: 1,
      bytes: 95,
      linesAdded: 4,
      linesUnknown: 1,
    });
    expect(out).toContain("+4 -0 lines (1 not counted)");
  });

  it("marks the vault's first snapshot", () => {
    expect(describeChanges({ ...base, files: [], added: 0, initial: true })).toBe("no file changes");
    expect(
      describeChanges({
        ...base,
        files: [{ path: "a.md", kind: "added", bytes: 3, lines: 1 }],
        added: 1,
        linesAdded: 1,
        bytes: 3,
        initial: true,
      })
    ).toContain("first snapshot");
  });
});

describe("the snapshot window", () => {
  const files: Record<string, FileEntry> = {
    "old.md": entry({ mtime: 1_754_000_000_000, h: "1".repeat(64) }),
    "newest.md": entry({ mtime: 1_754_000_900_000, h: "2".repeat(64) }),
    "middle.md": entry({ mtime: 1_754_000_500_000, h: "3".repeat(64) }),
  };

  async function open(over: Partial<HistoryDeps> = {}, calls?: Calls) {
    const d = deps({ snapshotFiles: async () => files, ...over }, calls);
    const modal = new SnapshotModal(new App() as never, d, snapshot());
    modal.open();
    await settle();
    return { modal, d };
  }

  it("ranks files by edit date, newest first, not alphabetically", async () => {
    const { modal } = await open();

    const names = rowsOf(modal)
      .map((r) => r.rendered.name)
      .filter((n) => n.endsWith(".md"));
    expect(names).toEqual(["newest.md", "middle.md", "old.md"]);
    expect(rowsOf(modal).find((r) => r.rendered.name === "newest.md")?.rendered.desc).toContain(
      "edited"
    );
  });

  it("keeps the filter working over the ranked list", async () => {
    const { modal } = await open();
    const filter = rowsOf(modal).find((r) => r.rendered.name === "Filter")!;
    // The render log accumulates across re-renders, so only rows drawn after the keystroke
    // describe the filtered list.
    const before = rowsOf(modal).length;

    filter.texts[0].change("dd");

    const names = rowsOf(modal)
      .slice(before)
      .map((r) => r.rendered.name)
      .filter((n) => n.endsWith(".md"));
    expect(names).toEqual(["middle.md"]);
  });

  it("writes straight away when nothing is at the path", async () => {
    const { modal, d } = await open({
      inspectRestore: async () => ({
        entry: entry(),
        currentHash: null,
        current: "absent",
        unsyncedEdits: false,
        suggestion: "x",
      }),
    });

    await rowsOf(modal).find((r) => r.rendered.name === "newest.md")!.buttons[0].click();
    await settle();

    // Bound to "nothing was there", so a file created in the meantime is not clobbered.
    expect(d.calls.restore).toEqual([
      { path: "newest.md", opts: { expectedHash: null } },
    ]);
    // No question asked: there was nothing there to protect.
    expect(Modal.shown.filter((m) => m instanceof RestoreDestinationModal)).toHaveLength(0);
  });

  it("skips with a notice when the live file is already identical", async () => {
    const { modal, d } = await open({
      inspectRestore: async () => ({
        entry: entry(),
        currentHash: entry().h,
        current: "identical",
        unsyncedEdits: false,
        suggestion: "x",
      }),
    });

    await rowsOf(modal).find((r) => r.rendered.name === "old.md")!.buttons[0].click();
    await settle();

    expect(d.calls.restore).toEqual([]);
    expect(Notice.shown.at(-1)).toContain("already identical");
  });

  it("asks where to put it when the live file differs", async () => {
    const { modal, d } = await open({
      inspectRestore: async () => ({
        entry: entry(),
        currentHash: "f".repeat(64),
        current: "differs",
        unsyncedEdits: true,
        suggestion: "old (restored 2026-08-05).md",
      }),
    });

    await rowsOf(modal).find((r) => r.rendered.name === "old.md")!.buttons[0].click();
    await settle();

    expect(d.calls.restore).toEqual([]);
    const asked = Modal.shown.at(-1)!;
    expect(asked).toBeInstanceOf(RestoreDestinationModal);
    expect(contentOf(asked).texts().join(" ")).toContain("never synced");
  });

  it("warns that a whole-vault restore overwrites unsynced edits", async () => {
    const { modal } = await open();

    rowsOf(modal).find((r) => r.rendered.name.startsWith("Restore the whole vault"))!.buttons[0].click();
    await settle();

    const confirm = contentOf(Modal.shown.at(-1)!).texts().join(" ");
    expect(confirm).toContain("never left this device");
    // The old copy claimed nothing is lost permanently, which was only true for synced files.
    expect(confirm).not.toContain("Nothing is lost permanently");
  });
});

describe("the restore destination window", () => {
  function open(inspection: Partial<RestoreInspection> = {}) {
    const choices: Array<{ destination?: string; overwrite?: boolean }> = [];
    const modal = new RestoreDestinationModal(new App() as never, {
      path: "Note.md",
      inspection: {
        entry: entry(),
        currentHash: "f".repeat(64),
        current: "differs",
        unsyncedEdits: false,
        suggestion: "Note (restored 2026-08-05).md",
        ...inspection,
      },
      onRestore: (c) => {
        choices.push(c);
      },
    });
    modal.open();
    return { modal, choices };
  }

  it("defaults to a copy, with the suggested name filled in", () => {
    const { modal, choices } = open();
    const row = rowsOf(modal).find((r) => r.rendered.name.startsWith("Save the restored copy"))!;
    expect(row.texts[0].getValue()).toBe("Note (restored 2026-08-05).md");

    const buttons = rowsOf(modal).at(-1)!.buttons;
    expect(buttons[0].text).toBe("Save a copy");
    expect(buttons[0].cta).toBe(true);
    buttons[0].click();

    expect(choices).toEqual([{ destination: "Note (restored 2026-08-05).md" }]);
  });

  it("uses an edited destination", () => {
    const { modal, choices } = open();
    rowsOf(modal)
      .find((r) => r.rendered.name.startsWith("Save the restored copy"))!
      .texts[0].change("  archive/Note.md  ");
    rowsOf(modal).at(-1)!.buttons[0].click();

    expect(choices).toEqual([{ destination: "archive/Note.md" }]);
  });

  it("refuses an empty destination instead of writing somewhere unexpected", () => {
    const { modal, choices } = open();
    rowsOf(modal)
      .find((r) => r.rendered.name.startsWith("Save the restored copy"))!
      .texts[0].change("   ");
    rowsOf(modal).at(-1)!.buttons[0].click();

    expect(choices).toEqual([]);
    expect(Notice.shown.at(-1)).toContain("path");
  });

  it("offers the overwrite as a second, explicit choice, and confirms it", () => {
    const { modal, choices } = open();
    const buttons = rowsOf(modal).at(-1)!.buttons;
    expect(buttons[1].text).toBe("Replace current file");
    buttons[1].click();

    // Pressing it asks rather than writing: this window was raised by the restore, not chosen,
    // so reaching the red button is not the same as meaning it.
    expect(choices).toEqual([]);
    const confirm = Modal.shown.at(-1)!;
    expect(contentOf(confirm).texts().join(" ")).toContain("Replace the current file?");
    // The confirmation restates what it costs. A confirm that says nothing is decoration.
    expect(contentOf(confirm).texts().join(" ")).toContain("may still be permanent");

    const confirmButtons = rowsOf(confirm).at(-1)!.buttons;
    expect(confirmButtons.map((b) => b.text)).toEqual(["Replace it", "Keep what is there"]);
    confirmButtons[0].click();

    // Only then, and still naming the version the dialog described, so a stale approval
    // cannot be spent on bytes nobody looked at.
    expect(choices).toEqual([{ overwrite: true, expectedHash: "f".repeat(64) }]);
  });

  it("writes nothing when the overwrite confirmation is declined", () => {
    const { modal, choices } = open();
    rowsOf(modal).at(-1)!.buttons[1].click();
    const confirm = Modal.shown.at(-1)!;
    rowsOf(confirm).at(-1)!.buttons[1].click(); // "Keep what is there"
    expect(choices).toEqual([]);
  });

  it("says an unsynced version exists nowhere else", () => {
    expect(contentOf(open({ unsyncedEdits: true }).modal).texts().join(" ")).toContain(
      "exists nowhere else"
    );
  });

  it("never promises a synced version is still recoverable", () => {
    const text = contentOf(open({ unsyncedEdits: false }).modal).texts().join(" ");
    // Matching this device's last synced state does not prove a retained snapshot still holds
    // those bytes: the device may have been offline past the retention window, or the chain
    // rerooted. A false safety claim is what motivates an irreversible overwrite.
    expect(text).toContain("matches what this device last synced");
    expect(text).toContain("may still be permanent");
    expect(text).not.toContain("loses nothing permanently");
    expect(text).not.toContain("already published");
  });

  it("cancels without restoring anything", () => {
    const { modal, choices } = open();
    rowsOf(modal).at(-1)!.buttons[2].click();

    expect(choices).toEqual([]);
    expect(isOpen(modal)).toBe(false);
  });
});

describe("describeRestore", () => {
  it("names where a copy actually landed, since it is not where the user asked", () => {
    expect(describeRestore({ kind: "copied", path: "a (2).md", requested: "a.md" })).toContain(
      "saved as a (2).md"
    );
  });

  it("does not claim to have written anything when nothing was written", () => {
    const out = describeRestore({ kind: "identical", path: "a.md", requested: "a.md" });
    expect(out).toContain("nothing was written");
    expect(out).not.toMatch(/^Restored/);
  });
});

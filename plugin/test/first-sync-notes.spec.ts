import { beforeEach, describe, expect, it } from "vitest";
import type { ConflictMode, FirstSyncNotes } from "../src/merge";
import { SyncEngine } from "../src/sync";
import type { SyncMode } from "../src/sync-policy";
import { FakeServer, FakeStore, FakeVault } from "./fakes";

const NOW = 1_754_000_000_000;
const NOTE = "note.md";
let vault: FakeVault;
let server: FakeServer;

function joining(opts: { firstSyncNotes?: FirstSyncNotes; conflictMode?: ConflictMode; mode?: SyncMode } = {}) {
  return new SyncEngine({
    vault, api: server, store: new FakeStore(), deviceName: "phone", now: () => NOW, ...opts,
  });
}

const copies = () => [...vault.files.keys()].filter((path) => path.includes(".conflict-"));

beforeEach(async () => {
  vault = new FakeVault();
  server = new FakeServer();
  await server.seedRemoteCommit({ [NOTE]: "same\ntheirs\n", "equal.md": "equal\n" });
  vault.set("equal.md", "equal\n");
});

describe("a note that differs at a first sync", () => {
  it("is one note with the lines of both unless the vault says otherwise", async () => {
    vault.set(NOTE, "same\nours\n");
    const engine = joining();
    expect((await engine.preview()).pull).toEqual([{ path: NOTE, action: "merge" }]);
    expect((await engine.sync()).conflicts).toEqual([]);
    expect(vault.text(NOTE)).toContain("ours\n");
    expect(vault.text(NOTE)).toContain("theirs\n");
    expect(copies()).toEqual([]);
  });

  it.each<SyncMode>(["two-way", "pull-only"])("stays apart when it is a conflict (%s)", async (mode) => {
    vault.set(NOTE, "same\nours\n");
    const engine = joining({ firstSyncNotes: "conflict", mode });
    const preview = await engine.preview();
    const result = await engine.sync();
    expect(copies()).toHaveLength(1);
    expect(preview.pull).toEqual([{ path: copies()[0], action: "write" }]);
    expect(result.conflicts).toEqual(copies());
    expect(vault.text(NOTE)).toBe("same\nours\n");
    expect(vault.text(copies()[0])).toBe("same\ntheirs\n");
    expect(vault.text("equal.md")).toBe("equal\n");
  });

  it("follows a conflict setting that overwrites", async () => {
    vault.set(NOTE, "same\nours\n", NOW - 1_000_000);
    const engine = joining({ firstSyncNotes: "conflict", conflictMode: "newest" });
    expect((await engine.preview()).pull).toEqual([{ path: NOTE, action: "write" }]);
    await engine.sync();
    expect(vault.text(NOTE)).toBe("same\ntheirs\n");
    expect(copies()).toEqual([]);
  });

  it("makes no copy of a blank note", async () => {
    vault.set(NOTE, "");
    const engine = joining({ firstSyncNotes: "conflict" });
    expect((await engine.preview()).pull).toEqual([{ path: NOTE, action: "merge" }]);
    await engine.sync();
    expect(vault.text(NOTE)).toBe("same\ntheirs\n");
    expect(copies()).toEqual([]);
  });

  it.each([
    ["draft", " ", "newest"],
    [" \t", "draft", "keep-both"],
    ["draft", " \r\n", "keep-both"],
  ] as const)("keeps the nonblank note intact (%j vs %j, %s)", async (ours, theirs, conflictMode) => {
    vault.set(NOTE, ours, NOW - 1000);
    await server.seedRemoteCommit({ [NOTE]: theirs, "equal.md": "equal\n" });
    const engine = joining({ firstSyncNotes: "conflict", conflictMode });
    const preview = await engine.preview();
    const result = await engine.sync();
    expect(vault.text(NOTE)).toBe("draft");
    expect(copies()).toEqual([]);
    expect(result.conflictDetails).toEqual([]);
    expect(preview.pull).toEqual([{ path: NOTE, action: "merge" }]);
    expect(preview.push).toEqual(theirs === "draft" ? [] : [{ path: NOTE, action: "update" }]);
  });

  it("applies to the first sync only: later, two new notes at one path are combined", async () => {
    const engine = joining({ firstSyncNotes: "conflict" });
    await engine.sync();
    vault.set("daily.md", "ours\n");
    await server.seedRemoteCommit({
      [NOTE]: "same\ntheirs\n", "equal.md": "equal\n", "daily.md": "theirs\n",
    });
    await engine.sync();
    expect(copies()).toEqual([]);
    expect(vault.text("daily.md")).toContain("ours\n");
    expect(vault.text("daily.md")).toContain("theirs\n");
  });
});

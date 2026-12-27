import { describe, it, expect } from "vitest";
import {
  alwaysSkip,
  ancestorDirs,
  countInScope,
  deepestFirst,
  globToRegExp,
  isConfigCodePath,
  isConfigPath,
  makeExcluder,
  makeFolderScopeFilter,
  makeScopeFilter,
  numberedPath,
  parseGlobs,
  pathError,
  pruneCandidates,
  restoreCopyPath,
  segmentKey,
  selfDirs,
  DEFAULT_CONFIG_DIR,
  LEGACY_PLUGIN_DIR,
  PLUGIN_DIR,
} from "../src/paths";

describe("pathError", () => {
  it("accepts ordinary vault paths", () => {
    expect(pathError("daily/2026-08-03.md")).toBeNull();
    expect(pathError("a.md")).toBeNull();
  });

  it("rejects the server's forbidden shapes", () => {
    expect(pathError("")).toMatch(/empty/);
    expect(pathError("/abs.md")).toMatch(/absolute/);
    expect(pathError("a\\b.md")).toMatch(/backslash/);
    expect(pathError("../escape.md")).toMatch(/dot segment/);
    expect(pathError("a//b.md")).toMatch(/empty path segment/);
    expect(pathError("x".repeat(1200))).toMatch(/1024/);
  });

  it("rejects control characters, which is also what catches macOS Icon files", () => {
    expect(pathError(`Icon${String.fromCharCode(13)}`)).toMatch(/control character/);
  });

  it("rejects segments with edge whitespace or a trailing dot", () => {
    expect(pathError("a /b.md")).toMatch(/leading\/trailing space/);
    expect(pathError("dir./b.md")).toMatch(/trailing dot/);
  });
});

describe("globToRegExp", () => {
  it("treats * as within-segment and ** as across segments", () => {
    expect(globToRegExp("*.md").test("a.md")).toBe(true);
    expect(globToRegExp("*.md").test("dir/a.md")).toBe(false);
    expect(globToRegExp(".obsidian/**").test(".obsidian/deep/nested.json")).toBe(true);
  });

  it("escapes regex metacharacters in literal text", () => {
    expect(globToRegExp("a+b.md").test("a+b.md")).toBe(true);
    expect(globToRegExp("a+b.md").test("aab.md")).toBe(false);
  });
});

describe("makeExcluder", () => {
  it("ignores blank lines so a trailing newline in settings is harmless", () => {
    const excluded = makeExcluder(["", "  ", ".trash/**"]);
    expect(excluded("a.md")).toBe(false);
    expect(excluded(".trash/x.md")).toBe(true);
  });
});

describe("alwaysSkip — junk", () => {
  it("skips OS and editor droppings anywhere in the tree", () => {
    for (const p of [
      ".DS_Store",
      "notes/.DS_Store",
      "Thumbs.db",
      "notes/thumbs.db",
      "desktop.ini",
      "notes/Desktop.ini",
    ]) {
      expect(alwaysSkip(p), p).toBe(true);
    }
  });

  it("skips Office lock files, which are transient by nature", () => {
    expect(alwaysSkip("~$report.docx")).toBe(true);
    expect(alwaysSkip("dir/~$sheet.xlsx")).toBe(true);
  });

  it("skips the macOS folder-icon marker (Icon + carriage return)", () => {
    expect(alwaysSkip(`Icon${String.fromCharCode(13)}`)).toBe(true);
    expect(alwaysSkip(`dir/Icon${String.fromCharCode(13)}`)).toBe(true);
  });

  it("skips VCS and dependency directories at any depth", () => {
    expect(alwaysSkip(".git/config")).toBe(true);
    expect(alwaysSkip("sub/.git/HEAD")).toBe(true);
    expect(alwaysSkip("node_modules/pkg/index.js")).toBe(true);
    expect(alwaysSkip("__MACOSX/._a")).toBe(true);
  });

  it("leaves real notes alone, including lookalike names", () => {
    for (const p of [
      "daily/2026-08-03.md",
      "Icon.md",
      "notes/desktop.ini.md",
      "gitignore.md",
      "my-node_modules-notes.md",
      "~tilde.md",
    ]) {
      expect(alwaysSkip(p), p).toBe(false);
    }
  });
});

describe("alwaysSkip — hard self-excludes", () => {
  it("never syncs this plugin's own directory", () => {
    // data.json holds the access token and the vault master key in plaintext. Uploading it
    // would put the key in the vault it protects; pulling another device's copy would
    // silently swap this device's identity.
    expect(alwaysSkip(`${PLUGIN_DIR}/data.json`)).toBe(true);
    expect(alwaysSkip(`${PLUGIN_DIR}/main.js`)).toBe(true);
    expect(alwaysSkip(`${LEGACY_PLUGIN_DIR}/data.json`)).toBe(true);
  });

  it("never syncs workspace layout files", () => {
    expect(alwaysSkip(".obsidian/workspace.json")).toBe(true);
    expect(alwaysSkip(".obsidian/workspace-mobile.json")).toBe(true);
  });

  // Other plugins' folders and themes used to be allowed here, on the grounds that
  // config-dir sync might want them. They are now hard-excluded: Obsidian executes that
  // content, so syncing it hands every writer to this vault code execution on every device
  // (and `plugins/<id>/data.json` is where other plugins keep their own credentials).
  // Obsidian's own settings JSON — the thing the toggle is actually for — still syncs.
  it("allows Obsidian's own settings files", () => {
    expect(alwaysSkip(".obsidian/hotkeys.json")).toBe(false);
    expect(alwaysSkip(".obsidian/app.json")).toBe(false);
  });
});

// The skips protect directories, and a directory is what the device's filesystem resolves a
// name to. The default macOS/Windows/iOS/Android volumes fold case, and NTFS resolves a
// stream-qualified component to the directory itself, so a byte-exact compare let any vault
// writer place plugin code, enablement state or this plugin's credentials file under another
// spelling of the same directory.
describe("alias spellings of the configuration directory", () => {
  const CUSTOM = ".config-obsidian";

  it("skips executable config and enablement state under any case of the directory", () => {
    for (const p of [
      ".Obsidian/plugins/x/main.js",
      ".OBSIDIAN/themes/T/theme.css",
      ".obsidian/Snippets/a.css",
      ".obsidian/PLUGINS/x/data.json",
      ".Obsidian/community-plugins.json",
      ".obsidian/Community-Plugins.json",
    ]) {
      expect(alwaysSkip(p), p).toBe(true);
      expect(isConfigCodePath(p), p).toBe(true);
    }
  });

  it("skips NTFS stream-qualified components of the directory", () => {
    expect(alwaysSkip(".obsidian::$INDEX_ALLOCATION/community-plugins.json")).toBe(true);
    expect(alwaysSkip(".obsidian::$INDEX_ALLOCATION/plugins/evil/main.js")).toBe(true);
    expect(alwaysSkip(".obsidian/plugins::$INDEX_ALLOCATION/x/main.js")).toBe(true);
  });

  it("skips this plugin's own folder under any spelling", () => {
    expect(alwaysSkip(".OBSIDIAN/plugins/cloudflare-rdo-sync/data.json")).toBe(true);
    expect(alwaysSkip(".obsidian/plugins/CLOUDFLARE-RDO-SYNC/data.json")).toBe(true);
    expect(alwaysSkip(".Obsidian/Plugins/Obsidian-Log-Sync/data.json")).toBe(true);
    expect(alwaysSkip(".CONFIG-OBSIDIAN/plugins/cloudflare-rdo-sync/data.json", CUSTOM)).toBe(true);
    expect(pruneCandidates([".OBSIDIAN/plugins/cloudflare-rdo-sync/x/y.md"], ".obsidian")).not.toContain(
      ".OBSIDIAN/plugins/cloudflare-rdo-sync"
    );
  });

  it("gates ordinary config behind the consent toggle under any case of the active directory", () => {
    expect(isConfigPath(".Obsidian/appearance.json")).toBe(true);
    expect(isConfigPath(".CONFIG-OBSIDIAN/app.json", CUSTOM)).toBe(true);
    expect(alwaysSkip(".Obsidian/workspace.json")).toBe(true);
  });

  it("keeps the active/default distinction: after a rename, the default folder is not consent-gated", () => {
    expect(isConfigPath(".obsidian/app.json", CUSTOM)).toBe(false);
    expect(isConfigPath(".Obsidian/app.json", CUSTOM)).toBe(false);
    expect(alwaysSkip(".Obsidian/plugins/x/main.js", CUSTOM)).toBe(true);
  });

  it("leaves look-alike names and ordinary notes alone", () => {
    for (const p of [".obsidian-notes/plugins/x/main.js", "obsidian/plugins/x.md", "Notes/.Obsidian.md", "a:b/c.md"]) {
      expect(alwaysSkip(p), p).toBe(false);
      expect(isConfigPath(p), p).toBe(false);
    }
    expect(alwaysSkip(".obsidian/hotkeys.json")).toBe(false);
    expect(segmentKey("Plugins::$INDEX_ALLOCATION")).toBe("plugins");
  });
});

// Obsidian lets a vault rename its configuration folder. Every rule that protects this
// plugin's own `data.json` — access token and master key, in plaintext — is keyed on that name,
// so a hardcoded `.obsidian` would upload the credentials of any vault that renamed it.
describe("a renamed configuration directory", () => {
  const CUSTOM = ".config-obsidian";

  it("skips our credential folder inside the directory the vault actually uses", () => {
    expect(alwaysSkip(`${CUSTOM}/plugins/cloudflare-rdo-sync/data.json`, CUSTOM)).toBe(true);
    expect(alwaysSkip(`${CUSTOM}/plugins/obsidian-log-sync/data.json`, CUSTOM)).toBe(true);
  });

  it("still protects both plugin ids after a switch away from a custom root", () => {
    expect(alwaysSkip(`${CUSTOM}/plugins/cloudflare-rdo-sync/data.json`)).toBe(true);
    expect(alwaysSkip(`${CUSTOM}/PLUGINS/Obsidian-Log-Sync/data.json`, ".new")).toBe(true);
    expect(alwaysSkip(`${CUSTOM}/hotkeys.json`)).toBe(false);
  });

  it("still skips the default directory as well, because a rename leaves the old one on disk", () => {
    expect(alwaysSkip(`${PLUGIN_DIR}/data.json`, CUSTOM)).toBe(true);
    expect(alwaysSkip(`${LEGACY_PLUGIN_DIR}/data.json`, CUSTOM)).toBe(true);
    expect(selfDirs(CUSTOM)).toContain(PLUGIN_DIR);
    expect(selfDirs(CUSTOM)).toHaveLength(4);
  });

  it("lists only the default pair when that is the directory in use", () => {
    expect(selfDirs(DEFAULT_CONFIG_DIR)).toEqual([PLUGIN_DIR, LEGACY_PLUGIN_DIR]);
    expect(selfDirs()).toEqual([PLUGIN_DIR, LEGACY_PLUGIN_DIR]);
  });

  it("skips workspace layout files under either name", () => {
    expect(alwaysSkip(`${CUSTOM}/workspace.json`, CUSTOM)).toBe(true);
    expect(alwaysSkip(`${CUSTOM}/workspace-mobile.json`, CUSTOM)).toBe(true);
    expect(alwaysSkip(".obsidian/workspace.json", CUSTOM)).toBe(true);
  });

  it("gates the config-directory opt-in on the active name only", () => {
    // Unlike the credential skip: a directory left over from a previous config-folder name is
    // ordinary content, not the config this vault's user consented to publish.
    expect(isConfigPath(`${CUSTOM}/app.json`, CUSTOM)).toBe(true);
    expect(isConfigPath(".obsidian/app.json", CUSTOM)).toBe(false);
  });

  it("carries through the scope filter the settings page counts with", () => {
    const files = [`${CUSTOM}/app.json`, `${CUSTOM}/plugins/cloudflare-rdo-sync/data.json`, "note.md"];
    const rules = { excludes: [], onlyPaths: [], syncConfigDir: false, configDir: CUSTOM };
    expect(files.filter(makeScopeFilter(rules))).toEqual(["note.md"]);
    // Opting in reaches the config files without ever reaching our own.
    expect(files.filter(makeScopeFilter({ ...rules, syncConfigDir: true }))).toEqual([
      `${CUSTOM}/app.json`,
      "note.md",
    ]);
  });
});

describe("parseGlobs", () => {
  it("takes one glob per line and drops the blanks", () => {
    expect(parseGlobs("a/**\n\n  b/*  \n")).toEqual(["a/**", "b/*"]);
  });

  it("treats an empty setting as no globs at all", () => {
    expect(parseGlobs("")).toEqual([]);
    expect(parseGlobs("   \n  ")).toEqual([]);
  });
});

describe("isConfigPath", () => {
  it("covers the directory and everything under it", () => {
    expect(isConfigPath(".obsidian")).toBe(true);
    expect(isConfigPath(".obsidian/app.json")).toBe(true);
  });

  it("does not catch a note whose name merely starts the same way", () => {
    expect(isConfigPath(".obsidian-notes/a.md")).toBe(false);
    expect(isConfigPath("notes/.obsidian/a.md")).toBe(false);
  });
});

// The settings page counts what a glob list would do without running a pass, so this predicate
// has to agree with the engine's own scope rule. A count that disagrees is worse than none.
describe("makeScopeFilter", () => {
  const VAULT = [
    "note.md",
    "log/2026-08-08.md",
    "img/a.png",
    ".trash/old.md",
    ".DS_Store",
    ".obsidian/app.json",
    `${PLUGIN_DIR}/data.json`,
  ];

  it("keeps ordinary files and drops junk, the config directory and our own folder", () => {
    const rules = { excludes: [".trash/**"], onlyPaths: [], syncConfigDir: false };
    expect(VAULT.filter(makeScopeFilter(rules))).toEqual(["note.md", "log/2026-08-08.md", "img/a.png"]);
  });

  it("lets the config directory in on request, still without our own folder", () => {
    const rules = { excludes: [".trash/**"], onlyPaths: [], syncConfigDir: true };
    const kept = VAULT.filter(makeScopeFilter(rules));
    expect(kept).toContain(".obsidian/app.json");
    expect(kept).not.toContain(`${PLUGIN_DIR}/data.json`);
  });

  it("narrows to the allow-list when there is one", () => {
    const rules = { excludes: [], onlyPaths: ["log/**"], syncConfigDir: false };
    expect(VAULT.filter(makeScopeFilter(rules))).toEqual(["log/2026-08-08.md"]);
  });

  it("applies excludes on top of the allow-list rather than instead of it", () => {
    const rules = { excludes: ["log/2026-08-08.md"], onlyPaths: ["log/**", "note.md"], syncConfigDir: false };
    expect(VAULT.filter(makeScopeFilter(rules))).toEqual(["note.md"]);
  });

  it("refuses a path the server would reject", () => {
    const inScope = makeScopeFilter({ excludes: [], onlyPaths: [], syncConfigDir: false });
    expect(inScope("bad\\path.md")).toBe(false);
    expect(inScope("/absolute.md")).toBe(false);
  });

  it("counts what it keeps", () => {
    expect(countInScope(VAULT, { excludes: [".trash/**"], onlyPaths: [], syncConfigDir: false })).toBe(3);
    expect(countInScope([], { excludes: [], onlyPaths: [], syncConfigDir: false })).toBe(0);
  });
});

describe("configuration-directory code is never synced", () => {
  // Syncing `.obsidian` is opt-in, but the opt-in must not include code Obsidian executes:
  // otherwise any writer to the vault — a plaintext server, or a device holding the master
  // key — can drop a main.js that runs on every other device at the next reload.
  it("hard-excludes plugins, themes and snippets whatever the toggle says", () => {
    for (const path of [
      ".obsidian/plugins/dataview/main.js",
      ".obsidian/plugins/dataview/manifest.json",
      ".obsidian/plugins/dataview/data.json",
      ".obsidian/themes/Minimal/theme.css",
      ".obsidian/snippets/tweaks.css",
      ".obsidian/community-plugins.json",
    ]) {
      expect(alwaysSkip(path)).toBe(true);
      expect(isConfigCodePath(path)).toBe(true);
    }
  });

  it("still syncs Obsidian's own settings files", () => {
    for (const path of [
      ".obsidian/app.json",
      ".obsidian/appearance.json",
      ".obsidian/hotkeys.json",
      ".obsidian/core-plugins.json",
    ]) {
      expect(alwaysSkip(path)).toBe(false);
      expect(isConfigCodePath(path)).toBe(false);
    }
  });

  it("covers a renamed config directory and the default one it left behind", () => {
    expect(alwaysSkip(".config/plugins/x/main.js", ".config")).toBe(true);
    expect(alwaysSkip(".obsidian/plugins/x/main.js", ".config")).toBe(true);
    // A vault folder that merely happens to be called "plugins" is ordinary content.
    expect(alwaysSkip("plugins/x/main.js", ".obsidian")).toBe(false);
    expect(alwaysSkip("notes/themes/a.css", ".obsidian")).toBe(false);
  });

  it("keeps them out of scope even with syncConfigDir on and a matching allow-list", () => {
    const inScope = makeScopeFilter({
      excludes: [],
      onlyPaths: [".obsidian/**"],
      syncConfigDir: true,
      configDir: ".obsidian",
    });
    expect(inScope(".obsidian/plugins/dataview/main.js")).toBe(false);
    expect(inScope(".obsidian/app.json")).toBe(true);
  });
});

describe("restore destination names", () => {
  it("puts the snapshot's date before the extension, not after it", () => {
    expect(restoreCopyPath("Note.md", "2026-08-05T11:22:33Z")).toBe(
      "Note (restored 2026-08-05).md"
    );
    expect(restoreCopyPath("a/b/Deep Note.md", "2026-01-31T00:00:00.000Z")).toBe(
      "a/b/Deep Note (restored 2026-01-31).md"
    );
  });

  it("handles names with no extension, and dotfiles whose dot is the name", () => {
    expect(restoreCopyPath("README", "2026-08-05T00:00:00Z")).toBe(
      "README (restored 2026-08-05)"
    );
    expect(restoreCopyPath("notes/.gitignore", "2026-08-05T00:00:00Z")).toBe(
      "notes/.gitignore (restored 2026-08-05)"
    );
  });

  it("keeps only the last extension of a multi-dot name", () => {
    expect(restoreCopyPath("archive.tar.gz", "2026-08-05T00:00:00Z")).toBe(
      "archive.tar (restored 2026-08-05).gz"
    );
  });

  it("says so rather than inventing a date when the timestamp is unparseable", () => {
    expect(restoreCopyPath("Note.md", "not a date")).toBe("Note (restored unknown date).md");
  });

  it("numbers a path before its extension", () => {
    expect(numberedPath("Note.md", 2)).toBe("Note (2).md");
    expect(numberedPath("a/b/Note.md", 7)).toBe("a/b/Note (7).md");
    expect(numberedPath("README", 3)).toBe("README (3)");
  });

  it("produces paths the server would accept", () => {
    expect(pathError(restoreCopyPath("Note.md", "2026-08-05T00:00:00Z"))).toBeNull();
    expect(pathError(numberedPath("Note.md", 2))).toBeNull();
  });
});

// Sync is file-only, so a whole-tree move arriving as a pull deletes the files and strands the
// old directories. This names the folders worth *asking* about; the emptiness check that
// decides is a filesystem one and lives in the vault adapter.
describe("pruneCandidates", () => {
  it("offers every ancestor of a deleted path, deepest first", () => {
    expect(pruneCandidates(["a/b/c/x.md"], DEFAULT_CONFIG_DIR)).toEqual(["a/b/c", "a/b", "a"]);
  });

  it("dedupes ancestors shared by siblings, in an order the input cannot change", () => {
    const expected = ["a/b", "a/z", "a"];
    expect(pruneCandidates(["a/b/x.md", "a/b/y.md", "a/z/w.md"], DEFAULT_CONFIG_DIR)).toEqual(
      expected
    );
    expect(pruneCandidates(["a/z/w.md", "a/b/y.md", "a/b/x.md"], DEFAULT_CONFIG_DIR)).toEqual(
      expected
    );
  });

  it("offers nothing for a deletion at the vault root", () => {
    expect(pruneCandidates(["root.md"], DEFAULT_CONFIG_DIR)).toEqual([]);
    expect(pruneCandidates([], DEFAULT_CONFIG_DIR)).toEqual([]);
  });

  it("never offers this plugin's own folder or anything inside it", () => {
    // The folder holds this device's access token and master key, and the running plugin
    // rewrites `data.json` from memory — removing it, even verified-empty, is not ours to do.
    for (const self of selfDirs()) {
      const offered = pruneCandidates([`${self}/cache/blob`], DEFAULT_CONFIG_DIR);
      expect(offered).toEqual([".obsidian/plugins", ".obsidian"]);
    }
  });

  it("keys the self-exclusion on the directory the vault actually uses", () => {
    const CUSTOM = ".config-obsidian";
    expect(pruneCandidates([`${CUSTOM}/plugins/cloudflare-rdo-sync/data.json`], CUSTOM)).toEqual([
      `${CUSTOM}/plugins`,
      CUSTOM,
    ]);
    // The default directory stays protected too: a renamed vault keeps the old copy on disk.
    expect(pruneCandidates([`${PLUGIN_DIR}/data.json`], CUSTOM)).toEqual([
      ".obsidian/plugins",
      ".obsidian",
    ]);
  });
});

describe("ancestorDirs", () => {
  it("names every strict ancestor, shallowest first, never the path itself", () => {
    expect(ancestorDirs("a/b/c/x.md")).toEqual(["a", "a/b", "a/b/c"]);
  });

  it("names nothing for a path at the vault root", () => {
    expect(ancestorDirs("x.md")).toEqual([]);
  });
});

describe("deepestFirst", () => {
  it("orders deepest first so a chain collapses in one sequential pass", () => {
    expect(deepestFirst(["a", "a/b/c", "a/b"])).toEqual(["a/b/c", "a/b", "a"]);
  });

  it("dedupes, and orders equal-depth siblings the same way whatever the input order", () => {
    expect(deepestFirst(["a/z", "a/b", "a/z"])).toEqual(["a/b", "a/z"]);
    expect(deepestFirst(["a/b", "a/z"])).toEqual(["a/b", "a/z"]);
  });

  it("is the order pruneCandidates already produced", () => {
    // The sort moved out of `pruneCandidates` so the cleanup command shares it. If these two
    // ever disagree, one of the two removers stops collapsing chains.
    expect(pruneCandidates(["a/b/x.md", "a/z/w.md"], DEFAULT_CONFIG_DIR)).toEqual(
      deepestFirst(["a", "a/b", "a/z"])
    );
  });
});

describe("makeFolderScopeFilter", () => {
  const rules = (over: Partial<Parameters<typeof makeFolderScopeFilter>[0]> = {}) =>
    makeFolderScopeFilter({ excludes: [], onlyPaths: [], syncConfigDir: false, ...over });

  it("excludes the folder a content glob was written for", () => {
    // The review case, and the default setting: `.trash/**` never matches `.trash` itself, so
    // asking the file predicate would have offered to remove a folder the user excluded.
    const inScope = rules({ excludes: [".trash/**"] });
    expect(inScope(".trash")).toBe(false);
    expect(inScope(".trash/old")).toBe(false);
    expect(inScope("notes")).toBe(true);
  });

  it("keeps an allow-list's own root, which the file globs do not match either", () => {
    const inScope = rules({ onlyPaths: ["notes/**"] });
    expect(inScope("notes")).toBe(true);
    expect(inScope("notes/deep")).toBe(true);
    expect(inScope("elsewhere")).toBe(false);
  });

  it("offers nothing under an allow-list that selects by extension", () => {
    // Documented and deliberate: no folder is inside `**/*.md`, and finding nothing is the
    // safe direction to be wrong in.
    expect(rules({ onlyPaths: ["**/*.md"] })("notes")).toBe(false);
  });

  it("never offers junk directories or this plugin's own folder", () => {
    const inScope = rules({ syncConfigDir: true });
    expect(inScope(".git")).toBe(false);
    expect(inScope("a/node_modules/pkg")).toBe(false);
    for (const self of selfDirs()) expect(inScope(self)).toBe(false);
  });

  it("follows the configuration-directory toggle", () => {
    expect(rules()(".obsidian/anything")).toBe(false);
    expect(rules({ syncConfigDir: true })(".obsidian/anything")).toBe(true);
  });

  it("refuses a folder the server would reject as a path", () => {
    expect(rules()("bad\\folder")).toBe(false);
  });
});

it.each(["\u2028", "\u2029"])("matches a recursive exclusion across a legal separator %j", separator => {
  const path = `Archive/a${separator}b/note.md`;
  expect(pathError(path)).toBeNull();
  expect(makeExcluder(["Archive/**"])(path)).toBe(true);
});

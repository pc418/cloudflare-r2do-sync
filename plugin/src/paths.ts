const MAX_PATH_BYTES = 1024;

/**
 * Obsidian's *default* configuration directory. A vault can rename it (Settings → About →
 * "Override config folder"), so no rule here may assume the literal: `Vault.configDir` holds
 * the live value and every predicate below takes it as an argument.
 */
export const DEFAULT_CONFIG_DIR = ".obsidian";

/** This plugin's folder, relative to whichever configuration directory the vault uses. */
const SELF_FOLDER = "plugins/cloudflare-rdo-sync";

/**
 * The unpublished pre-rename install can still contain `data.json` with live credentials.
 * Treat it as a self-directory forever: a renamed install must never upload the old copy.
 */
const LEGACY_SELF_FOLDER = "plugins/obsidian-log-sync";

/** This plugin's own folder in a default vault. Must never be synced — see `alwaysSkip`. */
export const PLUGIN_DIR = `${DEFAULT_CONFIG_DIR}/${SELF_FOLDER}`;
export const LEGACY_PLUGIN_DIR = `${DEFAULT_CONFIG_DIR}/${LEGACY_SELF_FOLDER}`;

/**
 * Every directory that can hold this plugin's own credentials, for a vault using `configDir`.
 *
 * Deliberately covers the **default** directory as well as the active one. Skipping too much
 * costs nothing — these are our own plugin ids — while skipping too little uploads `data.json`,
 * and with it the access token and the vault master key in plaintext. A vault whose config
 * folder was renamed after this plugin had run still has the old copy on disk.
 */
export function selfDirs(configDir: string = DEFAULT_CONFIG_DIR): string[] {
  const bases = configDir === DEFAULT_CONFIG_DIR ? [configDir] : [configDir, DEFAULT_CONFIG_DIR];
  return bases.flatMap((base) => [`${base}/${SELF_FOLDER}`, `${base}/${LEGACY_SELF_FOLDER}`]);
}

/**
 * One path segment as a filesystem may resolve it: NFC, lower-cased, and cut at the first `:`.
 *
 * The hard skips below protect directories, and a directory is whatever the device's
 * filesystem says a name refers to — not the bytes of the name. The default macOS, Windows,
 * iOS and Android volumes are case-insensitive, so `.Obsidian/plugins/x/main.js` lands in the
 * real `.obsidian`; NTFS also resolves a stream-qualified component such as
 * `.obsidian::$INDEX_ALLOCATION` to the directory itself. A byte-exact comparison waved both
 * through, which let any writer of this vault — a plaintext vault's server, any key-holding
 * device, a writable MCP agent — place files the skips exist to keep out.
 *
 * Only for comparisons against the protected directories. Paths are never rewritten with it,
 * and folding a legitimate note's name never matters here, because the only things compared
 * are this vault's config directory and the fixed names inside it.
 */
export function segmentKey(segment: string): string {
  const colon = segment.indexOf(":");
  return (colon === -1 ? segment : segment.slice(0, colon)).normalize("NFC").toLowerCase();
}

/** A character an 8.3 short name can hold, lower-cased as `segmentKey` leaves it. */
const SHORT_NAME_CHAR = /^[a-z0-9!#$%&'()\-@^_`{}~]$/;
const SHORT_NAME_PART = "[a-z0-9!#$%&'()\\-@^_`{}~]";
/** A name that is already a valid 8.3 name, for which Windows generates no alias. */
const VALID_SHORT_NAME = new RegExp(`^${SHORT_NAME_PART}{1,8}(\\.${SHORT_NAME_PART}{1,3})?$`);

/**
 * Whether a vault-root segment may be the Windows 8.3 short name of the vault-root folder
 * `dir` — `OBSIDI~1` for `.obsidian` — which NTFS resolves to the folder itself, exactly as it
 * does the stream suffix `segmentKey` cuts off.
 *
 * A conservative heuristic, **not** 8.3 canonicalisation: it accepts `<prefix>~<digits>`, at
 * most eight characters, whose 1–6 character prefix begins the folder's name once leading dots
 * and characters a short name cannot hold are removed. Windows can also produce names this
 * misses — a hashed `OB1A2B~1` after four collisions, a `.EXT` part for a name with an inner
 * dot, `_` for some replaced characters — and which alias a folder actually got is known only
 * to the volume. Being wrong in the other direction skips a vault-root folder that happens to
 * be called `OBSIDI~1`, which is not a name anyone types.
 */
function isShortNameOf(segment: string, dir: string): boolean {
  const match = /^(.{1,6})~([0-9]+)$/.exec(segmentKey(segment));
  if (match === null) return false;
  const [, prefix, digits] = match;
  if (prefix.length + 1 + digits.length > 8) return false;
  const name = segmentKey(dir);
  if (VALID_SHORT_NAME.test(name)) return false;
  const stem = [...name.replace(/^\.+/, "")].filter((ch) => SHORT_NAME_CHAR.test(ch)).join("");
  return stem.startsWith(prefix);
}

/** Whether a first path segment names the vault-root folder `dir`, short name included. */
function isSameRoot(segment: string, dir: string): boolean {
  return segmentKey(segment) === segmentKey(dir) || isShortNameOf(segment, dir);
}

/**
 * Whether `path` is `dir` or inside it, comparing each segment as `segmentKey` resolves it.
 * Every check against a protected directory goes through here, so no caller can reintroduce
 * the byte-exact comparison by hand.
 *
 * Every protected directory is rooted at a configuration folder, so the first segment also
 * matches that folder's 8.3 short name (`isShortNameOf`). Only the first: the configuration
 * folder lives at the vault root, and `notes/OBSIDI~1` is an ordinary folder.
 */
export function isUnderDir(path: string, dir: string): boolean {
  const p = path.split("/");
  const d = dir.split("/");
  if (p.length < d.length) return false;
  return d.every((segment, i) =>
    i === 0 ? isSameRoot(p[0], segment) : segmentKey(p[i]) === segmentKey(segment)
  );
}

/** Whether a first path segment names `configDir` or the default config directory. */
function isConfigRoot(segment: string, configDir: string): boolean {
  return isSameRoot(segment, configDir) || isSameRoot(segment, DEFAULT_CONFIG_DIR);
}

/**
 * Directories a set of deleted files may have left empty: every strict ancestor, deepest first.
 *
 * Sync is file-only — a folder exists only as the parent of a file it holds — so a whole-tree
 * move arriving as a pull deletes the files and leaves the directory skeleton standing at the
 * old path. These are candidates only. Whether a directory is *actually* empty is a filesystem
 * question, answered against a fresh listing by `VaultAdapter.removeFolderIfEmpty`, which is
 * what keeps excluded, skipped and unscanned content safe.
 *
 * The vault root is never a candidate, and neither is this plugin's own folder or anything
 * inside it: `selfDirs` holds this device's credentials, compared here exactly as `alwaysSkip`
 * compares them. Deepest-first is what lets a sequential caller collapse a whole chain in one
 * pass — `a/b` only becomes empty once `a/b/c` is gone.
 */
export function pruneCandidates(deleted: readonly string[], configDir: string): string[] {
  const selves = selfDirs(configDir);
  const dirs = new Set<string>();
  for (const path of deleted) {
    for (const dir of ancestorDirs(path)) {
      if (selves.some((self) => isUnderDir(dir, self))) continue;
      dirs.add(dir);
    }
  }
  return deepestFirst(dirs);
}

/** Every strict ancestor directory of a path, shallowest first. The vault root is not one. */
export function ancestorDirs(path: string): string[] {
  const segments = path.split("/");
  const dirs: string[] = [];
  for (let i = 1; i < segments.length; i++) dirs.push(segments.slice(0, i).join("/"));
  return dirs;
}

/**
 * Directories ordered so that a sequential remover collapses a whole chain in one pass: `a/b`
 * only becomes empty once `a/b/c` is gone. Shared by the pruning a sync pass does and the
 * standalone cleanup command, so both orders are the same order.
 */
export function deepestFirst(dirs: Iterable<string>): string[] {
  return [...new Set(dirs)].sort((a, b) => {
    const depth = b.split("/").length - a.split("/").length;
    if (depth !== 0) return depth;
    // Code-unit order, not `localeCompare`: equal-depth siblings are independent, so the only
    // thing this decides is that two runs over the same input produce the same list.
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * Configuration sub-directories whose contents Obsidian loads as code, or that decide which
 * code it loads: `plugins/` holds every community plugin's `main.js`, `themes/` and
 * `snippets/` hold CSS the app injects. `plugins/<id>/data.json` lives here too, and that is
 * where OTHER plugins keep their own credentials.
 */
const CONFIG_CODE_DIRS = new Set(["plugins", "themes", "snippets"]);

/** Top-level configuration files that decide which third-party code is enabled. */
const CONFIG_ENABLEMENT_FILES = new Set(["community-plugins.json"]);

/**
 * Whether a path inside a configuration directory carries executable or enablement state.
 *
 * Syncing the configuration directory is opt-in, but the opt-in used to include this: any
 * writer — a plaintext vault's server, or any device holding the master key — could place a
 * `main.js` that Obsidian executes on the next reload. That turns "my settings follow me
 * between devices" into "every writer to this vault can run code on all of them", which is a
 * much larger promise than the toggle makes. These paths are therefore excluded no matter
 * what the user's globs or the config toggle say, leaving the toggle to mean what it says:
 * Obsidian's own settings JSON.
 *
 * Checked against the active *and* default directory, for the same reason `selfDirs` is: a
 * renamed config folder leaves the old one on disk, and it holds the same executables.
 */
export function isConfigCodePath(path: string, configDir: string = DEFAULT_CONFIG_DIR): boolean {
  const segments = path.split("/");
  if (segments.length < 2) return false;
  if (!isConfigRoot(segments[0], configDir)) return false;
  const inner = segmentKey(segments[1]);
  if (segments.length >= 3 && CONFIG_CODE_DIRS.has(inner)) return true;
  return segments.length === 2 && CONFIG_ENABLEMENT_FILES.has(inner);
}

/** Files that are noise on every platform, matched by exact segment name. */
const JUNK_NAMES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "thumbs.db",
  "Desktop.ini",
  "desktop.ini",
  ".localized",
]);

/** Directories whose entire contents are noise, matched by exact segment name. */
const JUNK_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "__MACOSX"]);

/** macOS custom-folder-icon marker: the four letters plus a carriage return. */
function isIconMarker(segment: string): boolean {
  // Written by code point rather than an escape: the escape gets mangled into a literal
  // control byte by some editors, and a stray CR here would silently stop matching.
  return segment.length === 5 && segment.startsWith("Icon") && segment.charCodeAt(4) === 13;
}

/**
 * Paths this device refuses to sync no matter what the user's exclude globs say.
 *
 * Two kinds live here. **Junk** (OS droppings, VCS and dependency directories, Office lock
 * files) is skipped because syncing it is pointless churn. **Self-excludes** are a safety
 * rule: this plugin's own folder holds `data.json` with the access token and the vault
 * master key in plaintext, so uploading it would place the key inside the vault it
 * protects, and pulling another device's copy would silently replace this device's
 * identity mid-sync. Workspace layout files are per-device by nature and change constantly.
 *
 * Skips here are silent — unlike oversized or invalid paths, there is nothing for a user to
 * fix. Paths already on the remote are still carried into our snapshots, so a device
 * running an older version that uploaded junk does not get it deleted underneath it.
 */
export function alwaysSkip(path: string, configDir: string = DEFAULT_CONFIG_DIR): boolean {
  // A previous config root is no longer available from Vault.configDir. The
  // plugin ids, not the spelling of that root, identify our credential folders.
  const segments = path.split("/");
  if (segments.length >= 3) {
    const folder = `${segmentKey(segments[1])}/${segmentKey(segments[2])}`;
    if (folder === SELF_FOLDER || folder === LEGACY_SELF_FOLDER) return true;
  }
  // Third-party code and the files that enable it: see `isConfigCodePath`. Here rather than
  // behind the config toggle, because the toggle is a settings choice and this is not.
  if (isConfigCodePath(path, configDir)) return true;

  if (
    segments.length === 2 &&
    isConfigRoot(segments[0], configDir) &&
    isWorkspaceFile(segmentKey(segments[1]))
  ) {
    return true;
  }
  return segments.some(
    (seg) => JUNK_NAMES.has(seg) || JUNK_DIRS.has(seg) || seg.startsWith("~$") || isIconMarker(seg)
  );
}

function isWorkspaceFile(name: string): boolean {
  return name === "workspace.json" || (name.startsWith("workspace-") && name.endsWith(".json"));
}

/** Mirrors the server's path rules so we skip loudly instead of eating a 422 mid-commit. */
export function pathError(path: string): string | null {
  if (path.length === 0) return "empty path";
  if (new TextEncoder().encode(path).length > MAX_PATH_BYTES) return "path exceeds 1024 bytes";
  if (path.startsWith("/")) return "absolute path";
  if (path.includes("\\")) return "backslash in path";
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(path)) return "control character in path";
  if (path !== path.normalize("NFC")) return "path not NFC-normalized";
  for (const seg of path.split("/")) {
    if (seg === "") return "empty path segment";
    if (seg === "." || seg === "..") return "dot segment in path";
    if (seg !== seg.trim() || seg.endsWith(".")) {
      return "segment has leading/trailing space or trailing dot";
    }
  }
  return null;
}

/**
 * Splits a vault path into everything before the extension and the extension itself.
 *
 * A dot that opens the basename belongs to the name — `.gitignore` is not an extension — so a
 * suffix added by the helpers below lands before `.md` but after `.gitignore`.
 */
function splitExtension(path: string): [string, string] {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  if (dot <= slash + 1) return [path, ""];
  return [path.slice(0, dot), path.slice(dot)];
}

/**
 * Where a restored copy goes when the live file must not be touched: beside the original,
 * tagged with the date of the snapshot it came from, so restoring the same note from two
 * different snapshots produces two distinguishable files rather than one overwriting the other.
 */
export function restoreCopyPath(path: string, createdAt: string): string {
  const [stem, ext] = splitExtension(path);
  const date = /^\d{4}-\d{2}-\d{2}/.exec(createdAt)?.[0];
  return `${stem} (restored ${date ?? "unknown date"})${ext}`;
}

/** `Note.md` → `Note (2).md`. Used to step past an occupied restore destination. */
export function numberedPath(path: string, n: number): string {
  const [stem, ext] = splitExtension(path);
  return `${stem} (${n})${ext}`;
}

/** Glob support limited to what vault excludes need: `**`, `*`, `?`. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`, "s");
}

export function makeExcluder(globs: string[]): (path: string) => boolean {
  const patterns = globs.filter((g) => g.trim().length > 0).map(globToRegExp);
  return (path: string) => patterns.some((re) => re.test(path));
}

/**
 * Obsidian's configuration directory: opt-in, and never this plugin's own folder inside it.
 *
 * The **active** directory only, unlike `alwaysSkip`. This predicate gates the `syncConfigDir`
 * consent, and a directory left behind by a previous config-folder name is ordinary vault
 * content — not the config the user just agreed to publish.
 */
export function isConfigPath(path: string, configDir: string = DEFAULT_CONFIG_DIR): boolean {
  return isUnderDir(path, configDir);
}

/** One glob per line, blank lines dropped. The stored form of every glob setting. */
export function parseGlobs(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** The glob settings that decide whether a path is this device's business at all. */
export interface ScopeRules {
  excludes: string[];
  /** Allow-list; empty means the whole vault. */
  onlyPaths: string[];
  /** Whether ordinary configuration-directory files are in scope. */
  syncConfigDir: boolean;
  /** This vault's configuration directory. Defaults to `.obsidian` when the caller has none. */
  configDir?: string;
}

/**
 * Whether a path is one this device puts in its own snapshots.
 *
 * This mirrors `SyncEngine.#notScanned`, which composes the same five rules inline because its
 * snapshot loop has to distinguish a silent skip from a reported one. It lives here as a pure
 * function so the settings page can say what a glob list *would* do without running a pass —
 * a wrong glob is otherwise only discoverable from a sync's aftermath. Change one, change both.
 */
export function makeScopeFilter(rules: ScopeRules): (path: string) => boolean {
  const excluded = makeExcluder(rules.excludes);
  const only = rules.onlyPaths.filter((glob) => glob.trim().length > 0);
  const included = makeExcluder(only);
  const configDir = rules.configDir ?? DEFAULT_CONFIG_DIR;
  return (path: string) =>
    !alwaysSkip(path, configDir) &&
    pathError(path) === null &&
    (rules.syncConfigDir || !isConfigPath(path, configDir)) &&
    !excluded(path) &&
    (only.length === 0 || included(path));
}

/**
 * Whether a **folder** is this device's territory, for the empty-folder cleanup.
 *
 * Not `makeScopeFilter`. Those globs describe files, and asking them about a directory gives
 * the wrong answer in the ordinary case: the default exclude `.trash/**` does not match
 * `.trash` itself, so the file predicate would offer to remove a folder the user excluded,
 * and an allow-list of `notes/**` does not match `notes`, so it would refuse one this device
 * owns. Both are answered by asking about the folder **as a prefix** — `folder/` — as well as
 * about the bare path: `**` compiles to `.*`, which matches the empty remainder, so a glob
 * written for a folder's contents also answers for the folder.
 *
 * Known conservative case: an allow-list that selects by extension rather than by folder
 * (`**\/*.md`) matches no folder and no folder prefix, so nothing is offered. A cleanup that
 * finds nothing is the safe direction to be wrong in, and the alternative — deciding whether
 * any path under a folder *could* match a glob — is a different and much larger question.
 */
export function makeFolderScopeFilter(rules: ScopeRules): (folder: string) => boolean {
  const excluded = makeExcluder(rules.excludes);
  const only = rules.onlyPaths.filter((glob) => glob.trim().length > 0);
  const included = makeExcluder(only);
  const configDir = rules.configDir ?? DEFAULT_CONFIG_DIR;
  const orAsPrefix = (test: (path: string) => boolean, folder: string): boolean =>
    test(folder) || test(`${folder}/`);
  return (folder: string) =>
    !alwaysSkip(folder, configDir) &&
    pathError(folder) === null &&
    (rules.syncConfigDir || !isConfigPath(folder, configDir)) &&
    !orAsPrefix(excluded, folder) &&
    (only.length === 0 || orAsPrefix(included, folder));
}

export function countInScope(paths: readonly string[], rules: ScopeRules): number {
  const inScope = makeScopeFilter(rules);
  let kept = 0;
  for (const path of paths) if (inScope(path)) kept++;
  return kept;
}

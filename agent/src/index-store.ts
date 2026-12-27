/**
 * The search index: a plaintext mirror of the vault's text notes in the DO's SQLite.
 *
 * Phase 1's bounded scan fetches and decrypts blobs per question, which caps how much of a
 * real vault a single search can see (60 files / 2 MiB against ~820 blobs). This trades that
 * for one incremental catch-up per head move: diff the path map against what is indexed, fetch
 * only what changed, and answer every later query out of SQLite with no network at all.
 *
 * Two properties it must keep:
 *
 * - **Never load-bearing.** It is a cache of content that already exists in R2. `drop()`
 *   empties it and the next search rebuilds it; until then search falls back to the scan.
 *   Nothing is ever *only* here.
 * - **Bounded per call.** A first build over a large vault is hundreds of blob fetches, which
 *   is not a thing to attempt inside one request. Each catch-up does a chunk and records its
 *   progress, so an interrupted build resumes instead of restarting.
 *
 * It is a second, plaintext-shaped copy of note content on Cloudflare. That is a real cost,
 * and it is only acceptable because custody was already conceded when the master key became a
 * Worker secret — the same reasoning, applied once more, deliberately.
 */
import type { FileEntry } from "../../plugin/src/types";
import {
  collectLines,
  type SearchPlan,
  isProbablyText,
  MAX_FILE_BYTES,
  type SearchHit,
  type SearchResult,
} from "./search";

/** All the index needs from the vault. Narrow on purpose: it reads bytes, nothing more. */
export type BlobReader = { read(entry: FileEntry): Promise<Uint8Array> };

/**
 * Notes read into one catch-up when nothing else is spending. Bounds the work, not the
 * eventual coverage — a large vault converges over a handful of questions.
 *
 * A caller that has already fetched blobs in the same invocation must pass what is left of
 * `BLOB_BUDGET` instead; see `search`, which scans and then catches up in one invocation.
 */
export const INDEX_CHUNK = 25;

/**
 * What an index describes: one snapshot (`head`) seen under one policy (`policy`, the view's
 * fingerprint). Kept as two fields, never one joined string, so "same policy" is a comparison of
 * the policy itself and cannot be confused by a separator inside a glob.
 */
export interface IndexKey {
  head: string;
  policy: string;
}

export interface IndexStatus {
  /** The head the index fully describes, or null while it is still catching up. */
  head: string | null;
  rows: number;
  /** Notes still to read before the index matches the current head. */
  pending: number;
}

/** Only cache operations belong here. Policy reads and admin operations must fail loudly. */
export function optionalIndex<T>(operation: () => T): T | undefined {
  try {
    return operation();
  } catch {
    console.warn("Search index unavailable");
    return undefined;
  }
}

export class SearchIndex {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
    this.#sql.exec("CREATE TABLE IF NOT EXISTS index_meta (k TEXT PRIMARY KEY, v TEXT)");
    // Old rows may represent a failed read as empty content with a valid hash.
    // They cannot be migrated by merely adding the folded text column.
    if (this.#meta("format") !== "2") {
      this.#sql.exec(`
        DELETE FROM index_meta;
        DROP TABLE IF EXISTS notes;
        CREATE TABLE notes (
          path TEXT PRIMARY KEY,
          hash TEXT NOT NULL,
          content TEXT NOT NULL,
          folded TEXT NOT NULL
        );
      `);
      this.#setMeta("format", "2");
    }
  }

  #meta(key: string): string | null {
    const row = this.#sql.exec<{ v: string }>("SELECT v FROM index_meta WHERE k = ?", key).toArray()[0];
    return row?.v ?? null;
  }

  #setMeta(key: string, value: string | null): void {
    if (value === null) this.#sql.exec("DELETE FROM index_meta WHERE k = ?", key);
    else this.#sql.exec("INSERT OR REPLACE INTO index_meta (k, v) VALUES (?, ?)", key, value);
  }

  /** Forgets everything. The next search rebuilds; nothing is lost because nothing is only here. */
  drop(): void {
    // Fence in-flight scans and invalidate the stamp before touching plaintext.
    this.beginSearch();
    this.#sql.exec("DELETE FROM index_meta WHERE k NOT IN ('generation', 'format')");
    this.#sql.exec("DELETE FROM notes");
  }

  /**
   * Claim before fetching the snapshot, not just before building: a drop or a newer
   * search during the scan must supersede the old search too.
   *
   * A catch-up awaits blob fetches, and a Durable Object's input gate opens across them, so a
   * second search can run its own catch-up meanwhile — under a policy that has since narrowed.
   * Each build takes a new generation and writes only while it still holds the latest one, so
   * an older build resuming after the newer one recorded its policy can neither insert a row the
   * new policy excludes nor stamp the head.
   */
  beginSearch(): string {
    const next = String(Number(this.#meta("generation") ?? "0") + 1);
    this.#setMeta("generation", next);
    return next;
  }

  #holds(generation: string): boolean {
    return this.#meta("generation") === generation;
  }

  /**
   * Drops every row unless it was built under exactly this policy.
   *
   * Rows from another policy are never *served* — `isCurrent` checks the policy too — but they
   * are plaintext of notes the owner may just have excluded (or a redeploy denied), and they
   * would otherwise sit here until a search happened to catch up past them. An index with rows
   * and no recorded policy predates this record, so its policy is unknown and it goes too.
   */
  retainPolicy(policy: string): void {
    const stored = this.#meta("policy");
    if (stored === policy) return;
    this.drop();
    this.#setMeta("policy", policy);
  }

  #rowCount(): number {
    return this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM notes").toArray()[0]?.n ?? 0;
  }

  status(files?: Record<string, FileEntry>): IndexStatus {
    const rows = this.#rowCount();
    const pending = files === undefined ? Number(this.#meta("pending") ?? 0) : this.#outstanding(files).length;
    return { head: this.#meta("head"), rows, pending };
  }

  /** Paths whose indexed content is missing or stale for this snapshot. */
  #outstanding(files: Record<string, FileEntry>): string[] {
    const indexed = new Map(
      this.#sql.exec<{ path: string; hash: string }>("SELECT path, hash FROM notes").toArray().map((r) => [r.path, r.hash])
    );
    return Object.keys(files)
      .filter((path) => indexable(path, files[path]))
      .filter((path) => indexed.get(path) !== files[path].h)
      .sort((a, b) => files[b].mtime - files[a].mtime || a.localeCompare(b));
  }

  /**
   * Brings the index closer to `files`, doing at most `INDEX_CHUNK` reads.
   *
   * Returns whether the index now fully describes that snapshot. `head` is stamped only on
   * completion, so a half-built index never claims to be current — which is what lets `search`
   * decide honestly between using it and falling back.
   */
  async catchUp(
    view: BlobReader,
    key: IndexKey,
    files: Record<string, FileEntry>,
    opts: { budget?: number; generation?: string } = {}
  ): Promise<boolean> {
    if (opts.generation !== undefined && !this.#holds(opts.generation)) return false;
    this.retainPolicy(key.policy);
    const generation = this.beginSearch();
    this.#setMeta("head", null);
    const budget = Math.max(0, Math.min(opts.budget ?? INDEX_CHUNK, INDEX_CHUNK));
    const live = new Set(Object.keys(files).filter((p) => indexable(p, files[p])));
    for (const row of this.#sql.exec<{ path: string }>("SELECT path FROM notes").toArray()) {
      if (!live.has(row.path)) this.#sql.exec("DELETE FROM notes WHERE path = ?", row.path);
    }

    const outstanding = this.#outstanding(files);
    let pending = outstanding.length;
    this.#setMeta("pending", String(pending));
    // Rotate past failures, even a whole chunk of them. No placeholder row:
    // a failed read must still be outstanding on the next lap, even at the same head.
    const start = Math.max(0, outstanding.indexOf(this.#meta("next") ?? ""));
    const count = Math.min(pending, budget);
    for (let i = 0; i < count; i++) {
      const path = outstanding[(start + i) % outstanding.length];
      const bytes = await view.read(files[path]).catch(() => null);
      if (!this.#holds(generation)) return false;
      if (bytes === null) continue;
      const text = new TextDecoder().decode(bytes);
      this.#sql.exec(
        "INSERT OR REPLACE INTO notes (path, hash, content, folded) VALUES (?, ?, ?, ?)",
        path, files[path].h, text, fold(text)
      );
      this.#setMeta("pending", String(--pending));
    }
    this.#setMeta("next", count < outstanding.length ? outstanding[(start + count) % outstanding.length] : null);
    if (pending === 0) this.#setMeta("head", key.head);
    return pending === 0;
  }

  /**
   * True when the index describes exactly this snapshot *under this policy*.
   *
   * The key is head **and** policy fingerprint, never the head alone: excluding a folder
   * changes which notes may be searched without moving the head, and an index keyed on the
   * head would go on answering with rows the owner has just put out of scope.
   */
  isCurrent(key: IndexKey): boolean {
    return this.#meta("policy") === key.policy && this.#meta("head") === key.head;
  }

  /**
   * Answers a query out of SQLite. No network, no decryption, whole vault.
   *
   * `LIKE` rather than FTS5: it is a substring contract, which is what the tool promises and
   * what a token-based index would quietly change. The scan is in-process over content already
   * in memory-mapped storage, so it costs a fraction of one blob fetch.
   */
  query(plan: SearchPlan): SearchResult {
    // SQLite LIKE folds ASCII only. Fold both sides in JavaScript and recheck each
    // line with the scan predicate. Stream the cursor instead of buffering the vault.
    const rows = this.#sql.exec<{ path: string; content: string }>(
      "SELECT path, content FROM notes WHERE folded LIKE ? ESCAPE '\\' ORDER BY path",
      `%${escapeLike(fold(plan.query))}%`
    );
    const hits: SearchHit[] = [];
    let stoppedAt: string | undefined;
    for (const row of rows) {
      if (!plan.includes(row.path)) continue;
      if (collectLines(plan, hits, row.path, row.content)) {
        stoppedAt = row.path;
        break;
      }
    }
    // LIKE also searched nonmatching notes up to the cutoff. Count paths in
    // the same SQLite order, without reading any more note bodies.
    let candidates = 0;
    let scanned = 0;
    for (const { path } of this.#sql.exec<{ path: string }>("SELECT path FROM notes ORDER BY path")) {
      if (!plan.includes(path)) continue;
      candidates++;
      if (path === stoppedAt) scanned = candidates;
    }
    const more = stoppedAt !== undefined;
    return { hits, scanned: more ? scanned : candidates, spent: 0, candidates, more, source: "index" };
  }
}

// LIKE stops at NUL. A collision here is harmless: collectLines checks the original.
const fold = (text: string) => text.toLowerCase().replaceAll("\0", "\uFFFD");

/** Text, and small enough to be worth holding. Mirrors what the bounded scan would look at. */
function indexable(path: string, entry: FileEntry): boolean {
  return isProbablyText(path) && entry.size <= MAX_FILE_BYTES;
}

/** `%` and `_` are wildcards in LIKE; a query containing them must still mean itself. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

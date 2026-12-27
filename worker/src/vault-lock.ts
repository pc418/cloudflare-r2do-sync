import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";
import { ULID_RE, canonicalJson, manifestHashes, validateManifest, type Manifest } from "./manifest";
import { missingBlobs } from "./blobs";

export type CommitResult =
  | { ok: true; head: string }
  | { ok: false; code: "stale_head"; head: string | null }
  | { ok: false; code: "missing_blob"; hashes: string[] }
  | { ok: false; code: "duplicate_manifest_id"; message: string }
  | { ok: false; code: "gc_busy"; message: string }
  | { ok: false; code: "invalid_manifest"; message: string };

/**
 * The authoritative head plus permission to delete, or the reason permission was refused.
 * GC gets both from one call on purpose: the head it walks and the exclusion that makes the
 * walk still true when it deletes must come from the same instant.
 */
export type GcLeaseResult =
  | { ok: true; head: string | null; leaseId: string; expiresAt: number }
  | { ok: false; reason: "commit_in_flight" | "already_leased" | "index_changed" };

export interface GcPlan {
  generation: string | null;
  head: string | null;
  retainedIds: string[];
  liveHashes: string[];
  chainEtags: Array<{ id: string; etag: string }>;
  /** Retained snapshots whose parent link this run redirects across pruned history. */
  splices: GcSplice[];
  /** Snapshots the generational rule dropped this run; they become deletion candidates. */
  thinned: number;
  /**
   * Set when the walk found the index missing a snapshot R2 still holds. The index was
   * invalidated so the next run rebuilds it, and this plan must delete nothing.
   */
  incomplete?: string;
}

/**
 * One redirected parent link: what a retained snapshot's chain step becomes once the commits
 * between it and its nearest retained ancestor are collected.
 *
 * The manifest itself is never touched, so `survivor`'s own envelope still names its true
 * parent — the one a client authenticates against. This is server bookkeeping that lets the
 * index keep answering "what came before this" after the middle of the chain is gone.
 */
export interface GcSplice {
  /** The retained snapshot whose recorded link moves. */
  survivor: string;
  /** Its nearest retained ancestor: where the link now points. */
  spliceParent: string;
  /** Commits hidden between the two, including any an earlier splice already hid. */
  spliced: number;
  /** `survivor`'s reference delta recomposed against `spliceParent`. */
  added: string[];
  removed: string[];
}

/** How far the one-time reference-index migration got, and whether it is finished. */
export interface GcIndexProgress {
  done: boolean;
  /** Manifests whose delta this call recorded. */
  indexed: number;
  /** The link the next call resumes from, or null once the walk is complete. */
  cursor: string | null;
}

/** One link of the manifest chain, with everything the index stores about it. */
interface ChainLink {
  id: string;
  parent: string | null;
  uploadedAt: number;
  etag: string;
  hashes: Set<string>;
  /** Clear-envelope fields, kept so a history listing never has to re-read the manifest. */
  device: string;
  createdAt: string;
}

/** One row of a history listing: everything a snapshot list shows that is not encrypted. */
export interface HistoryEntry {
  id: string;
  /** The manifest's own parent, always. Never rewritten, so a client can authenticate it. */
  parent: string | null;
  uploadedAt: number;
  /** Null on a row indexed before these columns existed and not yet topped up. */
  device: string | null;
  createdAt: string | null;
  /**
   * The nearest retained ancestor when `parent` has been collected, else null. Advisory:
   * unlike `parent` it is a server claim no manifest can confirm, so it may order a listing
   * and scope a diff, but never carry a verdict about whether history is intact.
   */
  spliceParent: string | null;
  /** How many commits `spliceParent` skips over. Null when nothing was skipped. */
  pruned: number | null;
}

export interface HistoryPage {
  entries: HistoryEntry[];
  /**
   * False when the walk stopped because the index does not reach that far, rather than
   * because the chain ended or the limit was hit. The client must not read a short list as
   * "this vault has no more history" — that is the same mistake as reading a 5xx as a 404.
   */
  complete: boolean;
}

/**
 * An indexed snapshot as the chain walk reads it: the row, plus the splice it may carry.
 *
 * A type alias rather than an interface on purpose — `sql.exec<T>` constrains `T` to
 * `Record<string, SqlStorageValue>`, and only an alias of an object literal carries the implicit
 * index signature that satisfies it.
 */
type ChainRow = {
  id: string;
  parent: string | null;
  uploaded_at: number;
  etag: string;
  ref_sum: string | null;
  original_parent: string | null;
  original_etag: string | null;
  original_upload: number | null;
  device: string | null;
  created_at: string | null;
  splice_parent: string | null;
  spliced: number | null;
};

/** An independent checksum of a manifest's whole reference set, computed from the
 * manifest, never the delta. Addition lets GC check it in time proportional to the
 * changes rather than re-hashing a vault per survivor. The leading digit makes even
 * an all-zero hash count. This detects index damage, not malicious SQL edits. */
function referenceSum(hashes: Iterable<string>): bigint {
  let sum = 0n;
  for (const hash of hashes) sum += BigInt(`0x1${hash}`);
  return sum;
}

/** The boundary records both ends of the exact ordinary link retired by GC. The
 * manifest itself keeps its original parent, including across an index rebuild. */
function boundary(id: string, parent: string | null): string {
  return `${id}:${parent ?? ""}`;
}

function previous(row: ChainRow, tail: string | null): string | null {
  if (row.splice_parent !== null) return row.splice_parent;
  return tail === boundary(row.id, row.parent) ? null : row.parent;
}

/** Resolve every extra through its own true parents, not through the splice table.
 * Remove a link as we follow it: revisiting it before reaching an anchor is a cycle.
 * Memoizing resolved paths makes the whole forest linear even when branches merge. */
function verifyExtras(chain: ReadonlySet<string>, missing: string, extras: Map<string, string | null>): void {
  const known = new Set(chain).add(missing);
  for (const start of extras.keys()) {
    const path: string[] = [];
    let id = start;
    while (!known.has(id)) {
      const parent = extras.get(id);
      if (parent == null) {
        throw new Error(`missing parent ${missing} leaves unexplained manifest ${start}; refusing GC`);
      }
      extras.delete(id);
      path.push(id);
      id = parent;
    }
    for (const resolved of path) known.add(resolved);
  }
}

/** Manifests one `advanceHistoryDetail` call reads before handing control back. */
const DEFAULT_HISTORY_DETAIL_CHUNK = 25;

/**
 * Rows one listing request will answer with. The response is a few hundred bytes per row and
 * costs no R2 read, so this is a sanity bound on an attacker-supplied number, not a budget.
 */
const MAX_HISTORY_PAGE = 500;

/**
 * What an access token is allowed to do. `sync` is everything an ordinary device needs;
 * `reroot` is separate because it is the only operation that makes remote content stop
 * existing, and a stolen token should not carry the power to destroy history with it.
 *
 * `read` is strictly weaker than `sync`: it reads head, history, manifests, blobs and
 * settings, and reaches no route that changes anything. **`sync` implies it** rather than
 * `read` being an ingredient of it — every token already issued carries `sync` and not
 * `read`, so a route that demanded the literal scope would lock out every existing device.
 * Appended, not inserted: these lists are stored and returned in `ALL_SCOPES` order.
 */
export const ALL_SCOPES = ["sync", "reroot", "read"] as const;
export type TokenScope = (typeof ALL_SCOPES)[number];

export function isTokenScope(value: unknown): value is TokenScope {
  return typeof value === "string" && (ALL_SCOPES as readonly string[]).includes(value);
}

/**
 * `undefined` means the caller did not ask, which keeps the historical full authority. An
 * empty list is NOT the same thing and never becomes full — the route rejects it, and this
 * returns it unchanged so a direct RPC caller gets what it asked for rather than a surprise.
 */
function normalizeScopes(scopes: readonly TokenScope[] | undefined): TokenScope[] {
  if (scopes === undefined) return [...ALL_SCOPES];
  return ALL_SCOPES.filter((s) => scopes.includes(s));
}

/** A row written before scopes existed carries none; it predates the split, so it has all. */
function parseScopes(stored: string | null): TokenScope[] {
  if (stored === null || stored.trim() === "") return [...ALL_SCOPES];
  return ALL_SCOPES.filter((s) => stored.split(",").includes(s));
}

/**
 * Durable Object SQL refuses a statement with more than 100 bound parameters, so a batch is
 * sized in parameters and the row count falls out of how many columns it writes.
 */
const MAX_SQL_PARAMS = 100;

/**
 * Manifests one `advanceGcIndex` call will read before handing control back. Deliberately
 * modest: this is a once-per-vault migration, an incomplete index costs only retention (GC
 * declines to delete rather than deleting wrongly), and a bound that no invocation can
 * exceed is worth more than finishing in one go.
 */
const DEFAULT_GC_INDEX_CHUNK = 25;
// Extra reads during one-time legacy reconciliation, in addition to the usual index work.
const MAX_LEGACY_EXTRA_READS = 4;

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * Parent links one sweep will redirect. Each one costs a delta recomposition, and a vault
 * adopting generational retention over months of flat history has hundreds waiting — far
 * more than a request's ~10 ms of CPU affords in one go. Past the bound the walk stops
 * thinning and keeps what is left, so successive nightly runs converge on the same retained
 * set instead of one run trying to reach it and dying.
 */
const MAX_SPLICES_PER_RUN = 20;

/**
 * Which generation a snapshot belongs to, as a bucket key. Buckets are epoch-based on R2
 * upload time — the same clock retention already ages by — so they are deterministic and
 * free of timezone and ISO-week edge cases. One snapshot per bucket survives.
 */
function generationBucket(uploadedAt: number, dailyCutoff: number): string {
  return uploadedAt >= dailyCutoff
    ? `d${Math.floor(uploadedAt / DAY_MS)}`
    : `w${Math.floor(uploadedAt / WEEK_MS)}`;
}

function setDifference(from: ReadonlySet<string>, without: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const value of from) {
    if (!without.has(value)) out.push(value);
  }
  return out;
}

async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class VaultLock extends DurableObject<Env> {
  // Serializes commits: DO input gates do NOT close during external I/O (R2 awaits),
  // so CAS must be protected by an explicit in-instance queue.
  #commitChain: Promise<unknown> = Promise.resolve();
  /**
   * Non-zero while a commit is between verifying its blobs and advancing the head. GC may
   * not delete during that window: the commit has already been told its blobs exist.
   * Incremented and read with no `await` in between, which is what makes it a real mutex —
   * the DO is single-threaded between suspension points even though its input gate opens
   * across R2 I/O.
   */
  #commitInFlight = 0;
  /** Set once the durable ID registry is known to be populated, to skip the SQL read. */
  #registryReady = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Not awaitable in a constructor. A rejection here aborts the Durable Object, which is
    // the intended failure mode, so the drop is explicit rather than accidental.
    void ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        -- Table name predates the rename to "access tokens"; renaming it would be a
        -- storage migration for a cosmetic gain, so the rows stay where they are.
        CREATE TABLE IF NOT EXISTS devices (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          revoked_at TEXT
        );
        -- Every manifest ID this vault has EVER issued. Rows are never deleted, including
        -- when GC removes the object: an ID whose manifest is gone must still be refused,
        -- or a writer could re-create it pointing back into retained history and close the
        -- chain into a cycle that a walk cannot terminate.
        CREATE TABLE IF NOT EXISTS manifest_ids (
          id TEXT PRIMARY KEY,
          first_seen TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS manifest_index (
          id TEXT PRIMARY KEY,
          parent TEXT,
          uploaded_at INTEGER NOT NULL,
          etag TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS manifest_blob_deltas (
          manifest_id TEXT NOT NULL,
          hash TEXT NOT NULL,
          delta INTEGER NOT NULL CHECK(delta IN (-1, 1)),
          PRIMARY KEY (manifest_id, hash)
        );
        CREATE INDEX IF NOT EXISTS idx_manifest_blob_deltas_manifest
          ON manifest_blob_deltas(manifest_id);
        CREATE TABLE IF NOT EXISTS current_blob_refs (
          hash TEXT PRIMARY KEY
        );
        -- Where a retained snapshot's parent link goes once the commits between it and its
        -- nearest retained ancestor have been collected. Deliberately NOT part of the
        -- disposable reference index: the manifests that carried those links are deleted, so
        -- nothing outside this table can reconstruct the chain across a gap. A row dies only
        -- with the snapshot it belongs to (see pruneGcIndex), never with an index rebuild.
        CREATE TABLE IF NOT EXISTS manifest_splices (
          survivor_id TEXT PRIMARY KEY,
          splice_parent TEXT NOT NULL,
          spliced INTEGER NOT NULL
        );
      `);
      this.#addTokenColumns();
      this.#addHistoryColumns();
      // Nullable: older Workers still insert just id and first_seen. Unlike the
      // disposable index, the registry survives resets and remembers the original.
      const registry = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(manifest_ids)");
      if (!registry.toArray().some(({ name }) => name === "ref_sum")) {
        this.ctx.storage.sql.exec(`
          ALTER TABLE manifest_ids ADD COLUMN original_parent TEXT;
          ALTER TABLE manifest_ids ADD COLUMN original_etag TEXT;
          ALTER TABLE manifest_ids ADD COLUMN original_upload INTEGER;
          ALTER TABLE manifest_ids ADD COLUMN ref_sum TEXT;
        `);
      }
    });
  }

  /**
   * Adds the columns that carry a token's authority, for vaults created before they
   * existed. `ADD COLUMN ... DEFAULT` backfills existing rows, and the default is *full*
   * authority on purpose: an already-issued token belongs to a device that is syncing right
   * now, and silently demoting it would break that vault at its next reroot. Restricted
   * tokens are opt-in at mint time.
   */
  #addTokenColumns(): void {
    const columns = new Set(
      this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(devices)")
        .toArray()
        .map((row) => row.name)
    );
    if (!columns.has("scopes")) {
      this.ctx.storage.sql.exec(
        `ALTER TABLE devices ADD COLUMN scopes TEXT NOT NULL DEFAULT '${[...ALL_SCOPES].join(",")}'`
      );
    }
    if (!columns.has("expires_at")) {
      this.ctx.storage.sql.exec("ALTER TABLE devices ADD COLUMN expires_at TEXT");
    }
  }

  /**
   * Adds the clear-envelope columns a history listing needs, for vaults indexed before them.
   *
   * Nullable with no default, unlike the token columns: there is no value that would be true
   * for an existing row, and inventing one would put a wrong device name in front of the user.
   * Null means "not known yet" and `advanceHistoryDetail` fills it in; the listing route says
   * so rather than guessing.
   */
  #addHistoryColumns(): void {
    const columns = new Set(
      this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(manifest_index)")
        .toArray()
        .map((row) => row.name)
    );
    if (!columns.has("device")) {
      this.ctx.storage.sql.exec("ALTER TABLE manifest_index ADD COLUMN device TEXT");
    }
    if (!columns.has("created_at")) {
      this.ctx.storage.sql.exec("ALTER TABLE manifest_index ADD COLUMN created_at TEXT");
    }
  }

  #meta(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  #setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value
    );
  }

  #storedHead(): string | null {
    return this.#meta("head");
  }

  async getHead(): Promise<string | null> {
    return this.#storedHead();
  }

  /**
   * `scopes` narrows what the token may do; `expiresAt` (ISO) makes it stop working on its
   * own. Both default to the historical behaviour — full authority, no expiry — so that
   * minting from an older admin client is unchanged.
   */
  async mintToken(
    name: string,
    opts: { scopes?: readonly TokenScope[]; expiresAt?: string | null } = {}
  ): Promise<{ id: string; token: string; scopes: TokenScope[]; expiresAt: string | null }> {
    const scopes = normalizeScopes(opts.scopes);
    const expiresAt = opts.expiresAt ?? null;
    const id = crypto.randomUUID();
    const raw = new Uint8Array(32);
    crypto.getRandomValues(raw);
    const token = [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.ctx.storage.sql.exec(
      "INSERT INTO devices (id, name, token_hash, created_at, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      name,
      await sha256hex(token),
      new Date().toISOString(),
      scopes.join(","),
      expiresAt
    );
    return { id, token, scopes, expiresAt }; // raw token is returned once; only its hash is stored
  }

  /** Active tokens, oldest first. Token material is never stored in the clear, so it
   *  cannot be listed — this exists so rotation can revoke what it did not mint. */
  async listTokens(): Promise<
    { id: string; name: string; createdAt: string; scopes: TokenScope[]; expiresAt: string | null }[]
  > {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        name: string;
        created_at: string;
        scopes: string | null;
        expires_at: string | null;
      }>(
        "SELECT id, name, created_at, scopes, expires_at FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id"
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        scopes: parseScopes(row.scopes),
        expiresAt: row.expires_at,
      }));
  }

  async revokeToken(id: string): Promise<boolean> {
    const cursor = this.ctx.storage.sql.exec(
      "UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      new Date().toISOString(),
      id
    );
    return cursor.rowsWritten > 0;
  }

  /**
   * Identifies a valid, unrevoked, unexpired access token and says what it may do.
   * Returns null for anything else — an expired token is no more usable than a revoked one.
   */
  async verifyToken(token: string): Promise<{ id: string; scopes: TokenScope[] } | null> {
    const rows = this.ctx.storage.sql
      .exec<{ id: string; scopes: string | null; expires_at: string | null }>(
        "SELECT id, scopes, expires_at FROM devices WHERE token_hash = ? AND revoked_at IS NULL",
        await sha256hex(token)
      )
      .toArray();
    const row = rows[0];
    if (row === undefined) return null;
    if (row.expires_at !== null && Date.parse(row.expires_at) <= Date.now()) return null;
    return { id: row.id, scopes: parseScopes(row.scopes) };
  }

  // --- manifest ID registry ---------------------------------------------------------------

  #idRegistered(id: string): boolean {
    return (
      this.ctx.storage.sql.exec("SELECT id FROM manifest_ids WHERE id = ?", id).toArray().length > 0
    );
  }

  #registerId(id: string): void {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO manifest_ids (id, first_seen) VALUES (?, ?)",
      id,
      new Date().toISOString()
    );
  }

  /** Never re-baseline an issued identity from a possibly rewritten R2 object. */
  #registerManifest(link: Pick<ChainLink, "id" | "parent" | "uploadedAt" | "etag" | "hashes">): number {
    const sum = referenceSum(link.hashes).toString(16);
    const written = this.ctx.storage.sql.exec(
      `INSERT INTO manifest_ids (id, first_seen, original_parent, original_etag, original_upload, ref_sum)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
         original_parent = excluded.original_parent, original_etag = excluded.original_etag,
         original_upload = excluded.original_upload, ref_sum = excluded.ref_sum
       WHERE manifest_ids.ref_sum IS NULL`,
      link.id, new Date().toISOString(), link.parent, link.etag, link.uploadedAt, sum
    );
    if (written.rowsWritten === 0) {
      const same = this.ctx.storage.sql.exec<{ original_upload: number }>(
        `SELECT original_upload FROM manifest_ids WHERE id = ? AND original_parent IS ? AND original_etag = ? AND ref_sum = ?`,
        link.id, link.parent, link.etag, sum
      );
      const original = same.toArray()[0];
      if (original === undefined) throw new Error(`manifest ${link.id} changed since registration`);
      return original.original_upload;
    }
    return link.uploadedAt;
  }

  /**
   * Seeds the registry from the manifests already in the bucket, once, for vaults that
   * predate it. Runs inside the serialized commit path, so it cannot interleave with another
   * commit, and a failure here fails that commit loudly instead of leaving the registry
   * half-populated and quietly permitting reuse of the IDs it never read.
   */
  async #ensureIdRegistry(): Promise<void> {
    if (this.#registryReady) return;
    if (this.#meta("manifest_ids_backfilled") === "1") {
      this.#registryReady = true;
      return;
    }
    let cursor: string | undefined;
    do {
      const page = await this.env.VAULT.list({ prefix: "manifests/", cursor });
      for (const o of page.objects) {
        const id = o.key.slice("manifests/".length).replace(/\.json$/, "");
        if (ULID_RE.test(id)) this.#registerId(id);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
    const head = this.#storedHead();
    if (head !== null) this.#registerId(head);
    this.#setMeta("manifest_ids_backfilled", "1");
    this.#registryReady = true;
  }

  // --- GC reference index ---------------------------------------------------------------

  #gcIndexReady(): boolean {
    return this.#meta("gc_index_backfilled") === "1";
  }

  #needsRegistryCheck(): boolean {
    return this.ctx.storage.sql.exec(
      `SELECT 1 FROM manifest_index i LEFT JOIN manifest_ids m ON m.id = i.id
       WHERE m.ref_sum IS NULL LIMIT 1`
    ).toArray().length > 0;
  }

  /**
   * True between the first bounded migration call and the one that finishes it. From the
   * first call on, `current_blob_refs` holds the start head's set and every later head is a
   * descendant, so a commit landing between two calls can — and must — be recorded like any
   * other. Skipping it left a snapshot the finished index never knew about.
   */
  #gcIndexMigrating(): boolean {
    const cursor = this.#meta("gc_index_cursor");
    return !this.#gcIndexReady() && cursor !== null && cursor !== "";
  }

  /**
   * Throws away a reference index that turned out not to describe the chain, so the next
   * bounded migration call rebuilds it from the current head. Serialized with commits, and
   * refused under a live lease rather than pulling the index out from under a sweep.
   * `manifest_splices` survives, as it does every reset.
   */
  async #invalidateGcIndex(reason: string): Promise<void> {
    const run = this.#commitChain.then(() => {
      if (this.#gcLeaseUntil() > Date.now()) {
        throw new Error(`GC reference index is incomplete (${reason}) while a GC lease is held`);
      }
      this.ctx.storage.transactionSync(() => {
        this.#resetGcIndex();
        this.#setMeta("gc_index_backfilled", "");
      });
      console.log(JSON.stringify({ event: "gc_index_invalidated", reason }));
    });
    this.#commitChain = run.catch(() => {});
    await run;
  }

  /**
   * Empties the disposable index so it can be rebuilt from the chain. `manifest_splices` is
   * deliberately left alone: a splice records where a link goes now that the manifests it
   * used to pass through are deleted, and that is not derivable from anything else. Wiping it
   * would strand every snapshot older than the first gap outside the rebuilt index — and the
   * next sweep would then collect them as unreferenced.
   */
  #resetGcIndex(): void {
    this.#setMeta("gc_generation", crypto.randomUUID());
    this.ctx.storage.sql.exec("DELETE FROM manifest_blob_deltas");
    this.ctx.storage.sql.exec("DELETE FROM manifest_index");
    this.ctx.storage.sql.exec("DELETE FROM current_blob_refs");
    this.#setMeta("gc_index_cursor", "");
  }

  #writeIndexRow(link: {
    id: string;
    parent: string | null;
    uploadedAt: number;
    etag: string;
    device?: string;
    createdAt?: string;
  }): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO manifest_index (id, parent, uploaded_at, etag, device, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      link.id,
      link.parent,
      link.uploadedAt,
      link.etag,
      link.device ?? null,
      link.createdAt ?? null
    );
  }

  /**
   * The cheap half of index initialization, and the only half a commit is allowed to do.
   *
   * A vault with no head has no chain to translate, so its index is complete the moment it is
   * empty, and every commit from then on maintains it for the cost of one snapshot diff. A
   * vault that already has history is the opposite case: indexing it means downloading and
   * parsing every manifest still on the chain — tens of megabytes on a real vault, and
   * nowhere near what a request's CPU budget affords. That backfill belongs to the scheduled
   * GC run, the one caller that can afford it, so this leaves the index uninitialized and
   * `#recordGcIndex` stands aside until GC has built it.
   */
  #ensureGcIndexForNewVault(): void {
    if (this.#gcIndexReady()) return;
    if (this.#storedHead() !== null) return;
    this.ctx.storage.transactionSync(() => {
      this.#resetGcIndex();
      this.#setMeta("gc_index_backfilled", "1");
    });
  }

  #finishGcIndex(): void {
    this.#setMeta("gc_index_cursor", "");
    this.#setMeta("gc_index_backfilled", "1");
  }

  #isIndexed(id: string): boolean {
    return (
      this.ctx.storage.sql.exec("SELECT id FROM manifest_index WHERE id = ?", id).toArray().length >
      0
    );
  }

  async #readChainLink(id: string): Promise<ChainLink | null> {
    const object = await this.env.VAULT.get(`manifests/${id}.json`);
    if (object === null) return null;
    const parsed = validateManifest(await object.json());
    if (!parsed.ok) throw new Error(`stored manifest ${id} is invalid: ${parsed.message}`);
    if (parsed.manifest.id !== id) {
      throw new Error(`stored manifest ${id} identifies itself as ${parsed.manifest.id}`);
    }
    return {
      id,
      parent: parsed.manifest.parent,
      uploadedAt: object.uploaded.getTime(),
      etag: object.etag,
      hashes: new Set(manifestHashes(parsed.manifest)),
      device: parsed.manifest.device,
      createdAt: parsed.manifest.createdAt,
    };
  }

  /**
   * The manifest the next delta is measured from: the head on a fresh start, wherever the
   * previous call stopped on a resume. Null once there is nothing left to index.
   */
  async #startOrResumeGcIndex(): Promise<ChainLink | null> {
    const cursor = this.#meta("gc_index_cursor");
    if (cursor !== null && cursor !== "") {
      const resumed = await this.#readChainLink(cursor);
      if (resumed !== null) this.#checkIndexedManifest(cursor, resumed.etag);
      // The cursor names a manifest already recorded as retained, and GC will not delete
      // while the index is incomplete, so its disappearance is corruption rather than a race.
      if (resumed === null) throw new Error(`gc index cursor ${cursor} vanished from R2`);
      return resumed;
    }

    // Completion is the only thing recorded, so an abandoned earlier attempt leaves rows with
    // no flag and no cursor. Start from empty rather than layering onto a half-written index.
    this.ctx.storage.transactionSync(() => this.#resetGcIndex());
    const head = this.#storedHead();
    if (head === null) {
      this.ctx.storage.transactionSync(() => this.#finishGcIndex());
      return null;
    }
    const link = await this.#readChainLink(head);
    if (link === null) throw new Error(`head manifest ${head} is missing`);
    this.ctx.storage.transactionSync(() => {
      this.#writeIndexRow({ ...link, uploadedAt: this.#registerManifest(link) });
      // The head's own set is the live set every older delta is replayed against.
      this.#insertBatched(
        (values) => `INSERT INTO current_blob_refs (hash) VALUES ${values}`,
        [...link.hashes].map((hash) => [hash])
      );
      this.#setMeta("gc_index_cursor", link.id);
    });
    return link;
  }

  /**
   * The snapshot chain from the head back, answered from SQLite alone.
   *
   * This exists because the client's own walk is a linked list over the network: a manifest's
   * parent is only known once that manifest has been fetched AND decrypted, so N snapshots
   * cost N sequential round trips carrying the whole encrypted path map — megabytes, to draw a
   * list of dates. The index already stores the parent links; everything here is in the clear
   * on the manifest envelope anyway, so no decryption is involved and none is possible.
   *
   * Reads no R2. A row the index does not reach ends the walk with `complete: false` rather
   * than pretending the vault's history stops there.
   *
   * `opts.before` continues an earlier page. It names a row the client already holds, and the
   * server resolves that row's own link — never a start id from the client — so a continuation
   * cannot be handed a chain whose links do not join up, which is the same reason a page is
   * validated as a chain at all. A cursor row that is gone (a sweep can collect one between two
   * pages) is an incomplete page, not an error: it is a listing the client must not read as the
   * end of history.
   */
  listHistory(limit: number, opts: { splices?: boolean; before?: string } = {}): HistoryPage {
    const max = Math.max(1, Math.min(limit, MAX_HISTORY_PAGE));
    const entries: HistoryEntry[] = [];
    const seen = new Set<string>();
    let id = this.#storedHead();

    const tail = this.#meta("gc_tail");
    if (opts.before !== undefined) {
      const from = this.#chainRow(opts.before);
      if (from === undefined) return { entries, complete: false };
      // Same rule the uncursored walk applies at a gap: a client that did not ask for splices
      // reads `parent` as "the next row", so it must not be stepped over a collected stretch.
      if (from.splice_parent !== null && opts.splices !== true) return { entries, complete: false };
      seen.add(opts.before);
      id = previous(from, tail);
    }

    while (id !== null && entries.length < max) {
      // The one-use rule makes a repeat impossible unless the index itself is corrupt, and a
      // walk that trusted it anyway would spin until the limit. Same guard as the client's.
      if (seen.has(id)) return { entries, complete: false };
      seen.add(id);
      const row = this.#chainRow(id);
      if (row === undefined) return { entries, complete: false };
      entries.push({
        id: row.id,
        parent: row.parent,
        uploadedAt: row.uploaded_at,
        device: row.device,
        createdAt: row.created_at,
        spliceParent: row.splice_parent,
        pruned: row.splice_parent === null ? null : (row.spliced ?? 0),
      });
      // A caller that did not ask for splices is one that reads `parent` as "the next row",
      // so the chain it is given must actually be one. Stopping here hands it every snapshot
      // up to the gap and says the listing is short — which is exactly what it is, and what
      // sends such a client to walk the manifests itself rather than believe history ends.
      if (row.splice_parent !== null && opts.splices !== true) return { entries, complete: false };
      id = previous(row, tail);
    }
    return { entries, complete: true };
  }

  /** One indexed snapshot with the link it is actually followed by. Undefined when unindexed. */
  #chainRow(id: string): ChainRow | undefined {
    const row = this.ctx.storage.sql
      .exec<ChainRow>(
        `SELECT i.id, i.parent, i.uploaded_at, i.etag, i.device, i.created_at, s.splice_parent, s.spliced,
                m.ref_sum, m.original_parent, m.original_etag, m.original_upload
           FROM manifest_index i
           LEFT JOIN manifest_ids m ON m.id = i.id
           LEFT JOIN manifest_splices s ON s.survivor_id = i.id
          WHERE i.id = ?`,
        id
      )
      .toArray()[0];
    if (row !== undefined && row.ref_sum !== null &&
        (row.original_parent !== row.parent || row.original_etag !== row.etag || row.original_upload !== row.uploaded_at)) {
      throw new Error(`manifest ${id} index disagrees with the ID registry`);
    }
    return row;
  }

  /**
   * Fills `device` / `created_at` on rows indexed before those columns existed.
   *
   * Separate from `advanceGcIndex` because the two answer different questions: that one builds
   * the blob-reference index and refuses to run once it is complete, while this one tops up
   * columns on an index that is already complete and correct. Bounded and resumable for the
   * same reason — it reads manifests from R2, which is cheap only because it happens inside
   * Cloudflare rather than over the client's connection.
   *
   * Only a recorded boundary or a real root ends the walk. If GC moves a link during
   * a read, retry rather than declaring a missing or unresolved row complete.
   */
  async advanceHistoryDetail(opts: { maxManifests?: number } = {}): Promise<GcIndexProgress> {
    const max = Math.max(1, opts.maxManifests ?? DEFAULT_HISTORY_DETAIL_CHUNK);
    const run = this.#commitChain.then(async (): Promise<GcIndexProgress> => {
      let indexed = 0;
      const seen = new Set<string>();
      const head = this.#storedHead();
      const tail = this.#meta("gc_tail");
      let id = head;
      while (id !== null) {
        if (seen.has(id)) throw new Error(`manifest chain cycles at ${id}`);
        seen.add(id);
        const row = this.#chainRow(id);
        if (row === undefined) throw new Error(`missing history index row ${id}`);
        const next = previous(row, tail);
        if (row.created_at !== null) {
          id = next;
          continue;
        }
        const link = await this.#readChainLink(id);
        if (link === null || link.etag !== row.etag) throw new Error(`missing or changed manifest ${id}`);
        this.ctx.storage.sql.exec(
          "UPDATE manifest_index SET device = ?, created_at = ? WHERE id = ?",
          link.device,
          link.createdAt,
          id
        );
        id = next;
        if (++indexed >= max) return { done: false, indexed, cursor: id };
      }
      return { done: true, indexed, cursor: null };
    });
    this.#commitChain = run.catch(() => {});
    return run;
  }

  /**
   * Advances the one-time migration for vaults deployed before commit-side reference
   * indexing by at most `maxManifests` links, and says whether it is finished.
   *
   * Bounded and resumable on purpose. The walk costs one R2 `GET` and one JSON parse per
   * manifest — 104 manifests and 35.6 MB on the vault this was written for — while a request
   * on the free plan gets 10 ms of CPU and Cron Triggers are documented only as 15 minutes of
   * *wall* time, which is not a promise about CPU. So no invocation is assumed to finish it.
   * Each step commits its rows and its cursor in one transaction, which makes an invocation
   * killed mid-walk indistinguishable from one that stopped at its bound: the next call
   * resumes from the last committed link instead of starting over.
   */
  async advanceGcIndex(opts: { maxManifests?: number } = {}): Promise<GcIndexProgress> {
    // The completed case must not wait on a commit that is itself waiting for GC.
    const needsBoundary = this.#storedHead() !== null && this.#meta("gc_tail") === null;
    if (this.#gcIndexReady() && !needsBoundary && !this.#needsRegistryCheck()) {
      return { done: true, indexed: 0, cursor: null };
    }
    const max = Math.max(1, opts.maxManifests ?? DEFAULT_GC_INDEX_CHUNK);
    const run = this.#commitChain.then(async (): Promise<GcIndexProgress> => {
      if (this.#gcLeaseUntil() > Date.now()) throw new Error("cannot rebuild under a GC lease");
      // The same fence a commit takes: GC cannot acquire a deletion lease, and no commit can
      // advance the head, while the authoritative chain is being translated into SQLite.
      this.#commitInFlight++;
      try {
        if (this.#gcIndexReady()) return await this.#advanceRegistry(max);
        return await this.#advanceGcIndex(max);
      } finally {
        this.#commitInFlight--;
      }
    });
    this.#commitChain = run.catch(() => {});
    return run;
  }

  /** A pre-upgrade index can already contain faulty deltas. Check it against
   * manifests once, without clearing it or rewriting its deltas. Each registration
   * is a checkpoint. Walk only the active chain: a reroot can leave unrelated rows. */
  async #advanceRegistry(max: number): Promise<GcIndexProgress> {
    const tail = this.#meta("gc_tail");
    const seen = new Set<string>();
    let id = this.#storedHead();
    let child: ChainRow | undefined;
    const batch: ChainRow[] = [];
    let cursor: string | null = null;
    while (id !== null) {
      if (seen.has(id)) throw new Error(`manifest index cycles at ${id}`);
      const row = this.#chainRow(id);
      if (row === undefined) {
        // Reconcile a flat cut on the first sweep, not after the last chunk. A
        // real index hole still goes to the normal invalidation path in getGcPlan.
        if (child?.splice_parent === null && !(await this.env.VAULT.head(`manifests/${id}.json`))) {
          const pending = await this.#adoptLegacyTail(child.id, id, seen, max);
          if (pending !== null) return { done: false, indexed: 0, cursor: pending };
        }
        break;
      }
      seen.add(id);
      if (row.ref_sum === null) {
        if (batch.length < max) batch.push(row);
        else cursor ??= id;
      }
      child = row;
      id = previous(row, tail);
    }
    for (const row of batch) {
      const link = await this.#readChainLink(row.id);
      if (link === null || link.etag !== row.etag || link.parent !== row.parent || link.uploadedAt !== row.uploaded_at) {
        throw new Error(`manifest ${row.id} missing or changed during registry backfill`);
      }
      this.#registerManifest(link);
    }
    if (tail === null && cursor === null && child?.parent === null) {
      this.#setMeta("gc_tail", boundary(child.id, null));
    }
    return { done: cursor === null, indexed: batch.length, cursor };
  }

  /** Flat retention left no receipt. A failed commit or interrupted splice can
   * leave objects outside the walk, but an older survivor behind a genuine break
   * must never be collected. Re-list each time; only reuse an object's own
   * parent when its registered ETag still matches. Return the first unchecked
   * extra at the budget, without certifying the cut or advancing the chain. */
  async #adoptLegacyTail(
    id: string, parent: string, chain: ReadonlySet<string>, max: number
  ): Promise<string | null> {
    const generation = this.#meta("gc_generation");
    const head = this.#storedHead();
    if (this.#meta("gc_tail") !== null) throw new Error(`unexpected missing parent ${parent} of ${id}`);
    const extras = new Map<string, string | null>();
    let remaining = Math.min(max, MAX_LEGACY_EXTRA_READS);
    let cursor: string | undefined;
    do {
      const page = await this.env.VAULT.list({ prefix: "manifests/", cursor });
      for (const obj of page.objects) {
        const key = obj.key.slice("manifests/".length, -".json".length);
        if (!obj.key.endsWith(".json") || !ULID_RE.test(key) || key === parent) {
          throw new Error(`unexpected manifest ${obj.key} while reconciling missing parent ${parent}`);
        }
        if (chain.has(key)) continue;
        const receipt = this.ctx.storage.sql.exec<{ original_parent: string | null }>(
          "SELECT original_parent FROM manifest_ids WHERE id = ? AND original_etag = ?", key, obj.etag
        ).toArray()[0];
        if (receipt !== undefined) {
          extras.set(key, receipt.original_parent);
          continue;
        }
        if (remaining-- === 0) return key;
        const link = await this.#readChainLink(key).catch((cause: unknown) => {
          throw new Error(`cannot verify extra manifest ${key}; refusing GC`, { cause });
        });
        if (link === null || link.etag !== obj.etag) throw new Error(`extra manifest ${key} changed during reconciliation`);
        this.#registerManifest(link);
        extras.set(key, link.parent);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
    verifyExtras(chain, parent, extras);
    if (generation !== this.#meta("gc_generation") || head !== this.#storedHead() ||
        this.#gcLeaseUntil() > Date.now()) throw new Error("chain moved during legacy reconciliation");
    this.ctx.storage.transactionSync(() => {
      this.#registerId(parent);
      this.#setMeta("gc_tail", boundary(id, parent));
    });
    return null;
  }

  /** Only the path from the current head to the exact break can anchor legacy
   * extras. A resumed migration can have unrelated rows left in the index. */
  #chainToLegacyBreak(child: string, parent: string): Set<string> {
    const chain = new Set<string>();
    let id = this.#storedHead();
    while (id !== null) {
      if (chain.has(id)) throw new Error(`manifest index cycles at ${id}`);
      const row = this.#chainRow(id);
      if (row === undefined) throw new Error(`missing index row ${id} before legacy break at ${child}`);
      chain.add(id);
      if (id === child) {
        if (row.splice_parent === null && row.parent === parent) return chain;
        break;
      }
      id = previous(row, null);
    }
    throw new Error(`legacy break at ${child} naming ${parent} is not on the head chain`);
  }

  async #advanceGcIndex(maxManifests: number): Promise<GcIndexProgress> {
    const start = await this.#startOrResumeGcIndex();
    if (start === null) return { done: true, indexed: 0, cursor: null };
    // Annotated because the loop reassigns it from a value derived from itself, which TS
    // otherwise refuses to infer.
    let child: ChainLink = start;
    const tail = this.#meta("gc_tail");

    for (let indexed = 0; ; ) {
      const older = child;
      // Retained history continues past collected commits, and the splice table is the only
      // place that records where — the manifests carrying those links are the ones deleted.
      // Consulted ahead of the true parent because between a splice and its deletes both
      // exist for a moment, and the spliced link is the one the plan already walks.
      const splice = older.parent === null ? null : this.#spliceOf(older.id);
      const terminal = tail === boundary(older.id, older.parent);
      const parentId = splice?.spliceParent ?? (terminal ? null : older.parent);
      const parent = parentId === null ? null : await this.#readParentLink(parentId);
      if (parent === null) {
        // A splice names a snapshot this vault decided to keep. If that snapshot is not in
        // R2, the chain cannot be rebuilt — and finishing here would leave every older
        // retained snapshot outside the index, which the next sweep would read as garbage
        // and collect. Stop loudly instead: an unbuilt index only costs retention.
        if (splice !== null) {
          throw new Error(
            `splice parent ${parentId} of ${older.id} is missing from R2; refusing to rebuild ` +
              `an index that would drop retained history`
          );
        }
        if (parentId !== null) {
          const chain = this.#chainToLegacyBreak(older.id, parentId);
          const pending = await this.#adoptLegacyTail(older.id, parentId, chain, maxManifests);
          if (pending !== null) return { done: false, indexed, cursor: pending };
        }
        this.ctx.storage.transactionSync(() => {
          if (older.parent === null) this.#setMeta("gc_tail", boundary(older.id, null));
          this.#writeBlobDeltas(older.id, [...older.hashes], []);
          this.#finishGcIndex();
        });
        // An older Worker may have checkpointed the prefix without receipts.
        // Leave its validation to the next bounded registry walk from the head.
        if (this.#needsRegistryCheck()) {
          return { done: false, indexed: indexed + 1, cursor: this.#storedHead() };
        }
        return { done: true, indexed: indexed + 1, cursor: null };
      }
      this.ctx.storage.transactionSync(() => {
        this.#writeIndexRow({ ...parent, uploadedAt: this.#registerManifest(parent) });
        this.#writeBlobDeltas(
          older.id,
          setDifference(older.hashes, parent.hashes),
          setDifference(parent.hashes, older.hashes)
        );
        this.#setMeta("gc_index_cursor", parent.id);
      });
      child = parent;
      if (++indexed >= maxManifests) return { done: false, indexed, cursor: parent.id };
    }
  }

  async #readParentLink(parentId: string): Promise<ChainLink | null> {
    // A parent already in the index means the chain loops back into itself. Checked against a
    // stored row rather than an in-memory visited set, because this walk spans invocations.
    if (this.#isIndexed(parentId)) throw new Error(`manifest chain cycles at ${parentId}`);
    return this.#readChainLink(parentId);
  }

  /**
   * As many rows per statement as the parameter cap allows. At snapshot scale the per-row
   * alternative is thousands of boundary crossings, which is real CPU inside a request that
   * has ten milliseconds of it.
   */
  #insertBatched(statement: (values: string) => string, rows: readonly unknown[][]): void {
    if (rows.length === 0) return;
    const width = rows[0].length;
    const perStatement = Math.max(1, Math.floor(MAX_SQL_PARAMS / width));
    const row = `(${new Array<string>(width).fill("?").join(", ")})`;
    for (let i = 0; i < rows.length; i += perStatement) {
      const slice = rows.slice(i, i + perStatement);
      this.ctx.storage.sql.exec(statement(new Array<string>(slice.length).fill(row).join(", ")), ...slice.flat());
    }
  }

  /** Records `manifestId`'s reference delta against its parent. */
  #writeBlobDeltas(manifestId: string, added: readonly string[], removed: readonly string[]): void {
    this.#insertBatched(
      (values) => `INSERT INTO manifest_blob_deltas (manifest_id, hash, delta) VALUES ${values}`,
      [
        ...added.map((hash) => [manifestId, hash, 1]),
        ...removed.map((hash) => [manifestId, hash, -1]),
      ]
    );
  }

  #dropCurrentBlobRefs(hashes: readonly string[]): void {
    for (let i = 0; i < hashes.length; i += MAX_SQL_PARAMS) {
      const slice = hashes.slice(i, i + MAX_SQL_PARAMS);
      this.ctx.storage.sql.exec(
        `DELETE FROM current_blob_refs WHERE hash IN (${new Array<string>(slice.length).fill("?").join(", ")})`,
        ...slice
      );
    }
  }

  #spliceOf(id: string): { spliceParent: string; spliced: number } | null {
    const row = this.ctx.storage.sql
      .exec<{ splice_parent: string; spliced: number }>(
        "SELECT splice_parent, spliced FROM manifest_splices WHERE survivor_id = ?",
        id
      )
      .toArray()[0];
    return row === undefined ? null : { spliceParent: row.splice_parent, spliced: row.spliced };
  }

  /**
   * The reference delta of the first id in `ids` against the parent of the last one, by
   * summing the deltas along that stretch of chain.
   *
   * Sound because the ids are consecutive links and each row's delta is measured against the
   * next: the intermediate memberships telescope away, leaving `+1` for a hash the newest
   * snapshot has and the ancestor does not, `-1` for the reverse, and nothing for a hash both
   * or neither carry. That also makes composition associative, so recomposing an already
   * composed delta at the next tier transition is the same operation again.
   *
   * Batched by bound parameters, not rows, for the Durable Object's 100-parameter statement
   * cap; the per-batch sums are added up here, which is exact because they are integers.
   */
  #composeDeltas(ids: readonly string[]): { added: string[]; removed: string[] } {
    const net = new Map<string, number>();
    for (let i = 0; i < ids.length; i += MAX_SQL_PARAMS) {
      const slice = ids.slice(i, i + MAX_SQL_PARAMS);
      const rows = this.ctx.storage.sql
        .exec<{ hash: string; net: number }>(
          `SELECT hash, SUM(delta) AS net FROM manifest_blob_deltas
            WHERE manifest_id IN (${new Array<string>(slice.length).fill("?").join(", ")})
            GROUP BY hash`,
          ...slice
        )
        .toArray();
      for (const row of rows) net.set(row.hash, (net.get(row.hash) ?? 0) + row.net);
    }
    const added: string[] = [];
    const removed: string[] = [];
    for (const [hash, sum] of net) {
      // Telescoping bounds this at ±1. Anything larger means the ids were not one unbroken
      // stretch of chain, which would make the composed delta a wrong answer about what a
      // retained snapshot still references — the one thing GC must never get wrong.
      if (sum > 1 || sum < -1) {
        throw new Error(`composed delta for ${hash} is ${sum}; the spliced range is not contiguous`);
      }
      if (sum > 0) added.push(hash);
      else if (sum < 0) removed.push(hash);
    }
    return { added, removed };
  }

  /**
   * Builds the retained union from indexed deltas only; no R2 manifest download occurs.
   *
   * Retention is generational. Everything inside the dense window survives — the newest
   * `keepCount` snapshots or anything younger than `ageCutoff`, the same union that has
   * always defined it. Past that, one snapshot per generation survives: the newest of each
   * UTC day back to `dailyCutoff`, the newest of each week before that. The walk visits every
   * row and marks its bucket, so the survivor is the first one it meets — the newest — and a
   * bucket that is already settled can never gain a member, which is what makes successive
   * runs agree about what to keep.
   *
   * The pruned stretches between survivors are not simply forgotten: each becomes a splice
   * whose composed delta lets the next walk step straight from one survivor to the next.
   */
  async getGcPlan(opts: { keepCount: number; ageCutoff: number; dailyCutoff: number }): Promise<GcPlan> {
    if (!this.#gcIndexReady()) throw new Error("GC reference index is not initialized");
    const generation = this.#meta("gc_generation");
    const head = this.#storedHead();
    if (head === null) {
      return { generation, head: null, retainedIds: [], liveHashes: [], chainEtags: [], splices: [], thinned: 0 };
    }

    const retainedIds: string[] = [];
    const chainEtags: Array<{ id: string; etag: string }> = [];
    const splices: GcSplice[] = [];
    const liveHashes = new Set(
      this.ctx.storage.sql.exec<{ hash: string }>("SELECT hash FROM current_blob_refs").toArray().map((r) => r.hash)
    );
    let sum = referenceSum(liveHashes);
    const buckets = new Set<string>();
    const visited = new Set<string>();
    let thinned = 0;
    let cursor: string | null = head;
    let depth = 0;
    const tail = this.#meta("gc_tail");
    let child: ChainRow | undefined;
    // The newest retained snapshot so far, and the run of pruned ones found since. An empty
    // run is the ordinary parent-to-parent step; a non-empty one is a splice.
    let survivor: { id: string; spliced: number } | null = null;
    let pruned: Array<{ id: string; spliced: number }> = [];

    while (cursor !== null) {
      if (visited.has(cursor)) throw new Error(`manifest index cycles at ${cursor}`);
      const row = this.#chainRow(cursor);
      if (row === undefined) {
        // An ancestor the index lacks is the end of retained history only if a sweep
        // collected it. One R2 still holds is a hole — a snapshot the index never learned
        // about — and planning past it would read everything older as garbage and delete it.
        // The head itself can be such a hole (a commit the old migration skipped, with none
        // since), and rebuilding is the way out of that too; only a head R2 lost is fatal.
        if ((await this.env.VAULT.head(`manifests/${cursor}.json`)) !== null) {
          const reason = `manifest ${cursor} is in R2 but missing from the GC index`;
          await this.#invalidateGcIndex(reason);
          return { generation, head, retainedIds: [], liveHashes: [], chainEtags: [], splices: [], thinned: 0, incomplete: reason };
        }
        if (child === undefined) throw new Error(`head manifest ${cursor} is missing from R2 and the GC index`);
        // A splice promises its parent was kept; finding it collected is corruption.
        if (child.splice_parent !== null) throw new Error(`splice parent ${cursor} is missing from R2 and the GC index`);
        // Legacy reconciliation is bounded and serialized in advanceGcIndex.
        // Planning must never infer another cut or spend a second read budget.
        throw new Error(`unexpected missing parent ${cursor} of ${child.id}`);
      }
      visited.add(row.id);
      chainEtags.push({ id: row.id, etag: row.etag });
      const dense = depth < opts.keepCount || row.uploaded_at >= opts.ageCutoff;
      // Marked by every snapshot, dense ones included. The generation a snapshot belongs to
      // is a fact about when it was uploaded, not about whether this run happens to keep it
      // for another reason — so a day whose newest snapshots are still inside the dense
      // window is already represented, and its older ones thin out now rather than lingering
      // until the window slides past them.
      const bucket = generationBucket(row.uploaded_at, opts.dailyCutoff);
      const first = !buckets.has(bucket);
      buckets.add(bucket);
      // Opening a run of pruned snapshots is what costs a splice; extending one is free, so
      // the bound is checked here rather than per snapshot.
      const keep = dense || first || (pruned.length === 0 && splices.length >= MAX_SPLICES_PER_RUN);
      if (keep) {
        if (survivor !== null) {
          const composed = this.#composeDeltas([survivor.id, ...pruned.map((p) => p.id)]);
          // What this step's ancestor holds and its child no longer does. Adding it is how
          // the union grows to cover every retained snapshot without ever materializing one.
          for (const hash of composed.removed) liveHashes.add(hash);
          sum += referenceSum(composed.removed) - referenceSum(composed.added);
          if (pruned.length > 0) {
            splices.push({
              survivor: survivor.id,
              spliceParent: row.id,
              spliced: pruned.reduce((n, p) => n + 1 + p.spliced, survivor.spliced),
              added: composed.added,
              removed: composed.removed,
            });
          }
        }
        if (sum.toString(16) !== row.ref_sum) {
          throw new Error(`blob reference index disagrees with manifest ${row.id}; refusing GC`);
        }
        retainedIds.push(row.id);
        survivor = { id: row.id, spliced: row.spliced ?? 0 };
        pruned = [];
      } else {
        pruned.push({ id: row.id, spliced: row.spliced ?? 0 });
        thinned++;
      }
      child = row;
      cursor = previous(row, tail);
      depth++;
    }
    // Pruning records the last survivor as the new boundary even when an open run
    // has no older survivor to splice onto.
    return { generation, head, retainedIds, liveHashes: [...liveHashes], chainEtags, splices, thinned };
  }

  /**
   * Redirects the parent links this run's plan chose, under the same fence as the deletes.
   *
   * Runs before anything is removed, so the index never points through a manifest that is
   * already gone. One transaction per splice: a run killed part-way leaves the splices it
   * finished, whose skipped snapshots the next plan simply never visits and the next sweep
   * collects.
   */
  async applyGcSplices(
    leaseId: string,
    expectedHead: string,
    splices: readonly GcSplice[]
  ): Promise<boolean> {
    if (this.#meta("gc_lease_id") !== leaseId || this.#gcLeaseUntil() <= Date.now()) return false;
    if (this.#storedHead() !== expectedHead) return false;
    this.#setMeta("gc_generation", crypto.randomUUID());
    for (const splice of splices) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "DELETE FROM manifest_blob_deltas WHERE manifest_id = ?",
          splice.survivor
        );
        this.#writeBlobDeltas(splice.survivor, splice.added, splice.removed);
        this.ctx.storage.sql.exec(
          `INSERT INTO manifest_splices (survivor_id, splice_parent, spliced) VALUES (?, ?, ?)
             ON CONFLICT(survivor_id) DO UPDATE
               SET splice_parent = excluded.splice_parent, spliced = excluded.spliced`,
          splice.survivor,
          splice.spliceParent,
          splice.spliced
        );
      });
    }
    return true;
  }

  /**
   * Prunes only the disposable GC index, plus every splice row that mentions a snapshot being
   * removed — at either end of the link. No permanent manifest ID is ever freed. Splices between
   * survivors stay: those are the chain.
   */
  async pruneGcIndex(
    leaseId: string,
    expectedHead: string,
    manifestIds: readonly string[],
    oldest: string
  ): Promise<boolean> {
    if (this.#meta("gc_lease_id") !== leaseId || this.#gcLeaseUntil() <= Date.now()) return false;
    if (this.#storedHead() !== expectedHead) return false;
    const last = this.#chainRow(oldest);
    if (last === undefined) throw new Error("oldest survivor vanished from the index");
    // Even an object outside the chain may predate the first registry backfill. Burn
    // its ID before deletion; a crash here reserves IDs but cannot lose an object.
    const now = new Date().toISOString();
    this.#insertBatched(
      (values) => `INSERT OR IGNORE INTO manifest_ids (id, first_seen) VALUES ${values}`,
      manifestIds.map((id) => [id, now])
    );
    this.ctx.storage.transactionSync(() => {
      this.#setMeta("gc_generation", crypto.randomUUID());
      this.#setMeta("gc_tail", boundary(last.id, last.parent));
      for (const id of manifestIds) {
        this.ctx.storage.sql.exec("DELETE FROM manifest_blob_deltas WHERE manifest_id = ?", id);
        this.ctx.storage.sql.exec("DELETE FROM manifest_index WHERE id = ?", id);
        // Its own splice, if it had one, describes a link nothing can follow any more.
        this.ctx.storage.sql.exec("DELETE FROM manifest_splices WHERE survivor_id = ?", id);
        // And any splice *pointing at* it. Mid-chain there is never one left by now: the plan
        // re-pointed whoever reached this snapshot at the next survivor, and `applyGcSplices`
        // wrote that before any delete, so a row still naming a dead snapshot is one the plan
        // could not replace. That happens at the end of the chain, where thinning the oldest
        // retained snapshot leaves nothing older to splice onto — and the row left behind is
        // invisible until an index rebuild tries to follow it and refuses, permanently.
        // Removing it says the true thing: this is now the oldest snapshot, and what came
        // before it is gone.
        this.ctx.storage.sql.exec("DELETE FROM manifest_splices WHERE splice_parent = ?", id);
      }
    });
    return true;
  }

  #recordGcIndex(
    manifest: Manifest,
    parentHashes: ReadonlySet<string>,
    uploadedAt: number,
    etag: string
  ): void {
    // A vault whose pre-index history has not been translated yet has no consistent index to
    // extend, and extending it anyway would leave `current_blob_refs` missing every hash this
    // snapshot inherited — a live set that GC would delete against. The scheduled backfill
    // reads this manifest off the head chain instead. Once the migration has *started*, the
    // live set is the start head's, so commits from then on extend it (`#gcIndexMigrating`).
    const next = new Set(manifestHashes(manifest));
    this.#registerManifest({ id: manifest.id, parent: manifest.parent, uploadedAt, etag, hashes: next });
    if (!this.#gcIndexReady() && !this.#gcIndexMigrating()) return;
    this.#writeIndexRow({
      id: manifest.id,
      parent: manifest.parent,
      uploadedAt,
      etag,
      device: manifest.device,
      createdAt: manifest.createdAt,
    });
    // A new root replaces the live set outright instead of differing from a parent.
    if (manifest.parent === null) this.ctx.storage.sql.exec("DELETE FROM current_blob_refs");
    const added = setDifference(next, parentHashes);
    const removed = setDifference(parentHashes, next);
    this.#writeBlobDeltas(manifest.id, added, removed);
    this.#insertBatched(
      (values) => `INSERT OR IGNORE INTO current_blob_refs (hash) VALUES ${values}`,
      added.map((hash) => [hash])
    );
    this.#dropCurrentBlobRefs(removed);
  }

  // --- GC lease ---------------------------------------------------------------------------

  #gcLeaseUntil(): number {
    return Number(this.#meta("gc_lease_until") ?? "0");
  }

  /**
   * Grants GC exclusive use of the delete phase and hands back the head it may treat as
   * live. Refused while a commit is mid-flight, because that commit has already verified
   * its blobs against a bucket GC is about to prune.
   *
   * The lease is durable and expires on its own: a scheduled run killed mid-sweep must not
   * be able to block every commit until someone notices.
   */
  async acquireGcLease(opts: { ttlMs: number; generation?: string | null }): Promise<GcLeaseResult> {
    if (this.#commitInFlight > 0) return { ok: false, reason: "commit_in_flight" };
    const now = Date.now();
    if (this.#gcLeaseUntil() > now) return { ok: false, reason: "already_leased" };
    // A sweep can change the chain without moving its head. Each editing RPC
    // invalidates even plans made *during* its lease, before that edit.
    if (opts.generation !== undefined && opts.generation !== this.#meta("gc_generation")) {
      return { ok: false, reason: "index_changed" };
    }
    const leaseId = crypto.randomUUID();
    const expiresAt = now + opts.ttlMs;
    this.#setMeta("gc_lease_id", leaseId);
    this.#setMeta("gc_lease_until", String(expiresAt));
    return { ok: true, head: this.#storedHead(), leaseId, expiresAt };
  }

  /**
   * Extends the lease, but only while this caller demonstrably still owns it.
   *
   * This is the fencing check, and both halves matter. A sweep that ran past its TTL has
   * already stopped excluding commits, so one may have landed and made its live set stale —
   * it must not keep deleting against that set, and `false` here is how it finds out. And if
   * another sweep has since taken the lease, the id no longer matches, so the lapsed sweep
   * cannot renew (or release) what is now someone else's.
   */
  async renewGcLease(leaseId: string, opts: { ttlMs: number }): Promise<boolean> {
    if (this.#meta("gc_lease_id") !== leaseId) return false;
    // The request may have been sent before expiry but arrived after a commit.
    const now = Date.now();
    if (this.#gcLeaseUntil() <= now) return false;
    this.#setMeta("gc_lease_until", String(now + opts.ttlMs));
    return true;
  }

  /** A renewal response can arrive after its lease expired. Unlike manifest IDs,
   * an orphan hash can become live again. Check ownership where the delete starts
   * and serialize it with commits until R2 settles, even if the lease lapses. */
  async deleteGcBlobs(leaseId: string, hashes: readonly string[], expectedHead: string): Promise<boolean> {
    const run = this.#commitChain.then(async () => {
      if (this.#meta("gc_lease_id") !== leaseId || this.#gcLeaseUntil() <= Date.now()) return false;
      if (this.#storedHead() !== expectedHead) return false;
      await this.env.VAULT.delete(hashes.map((hash) => `blobs/${hash}`));
      return true;
    });
    this.#commitChain = run.catch(() => {});
    return run;
  }

  /**
   * Releases the lease. With a `leaseId` this is ownership-checked, so a sweep whose lease
   * lapsed cannot clear the one a later sweep is holding. Without one it force-clears, which
   * only tests do.
   */
  async releaseGcLease(leaseId?: string): Promise<void> {
    if (leaseId !== undefined && this.#meta("gc_lease_id") !== leaseId) return;
    this.#setMeta("gc_lease_until", "0");
    this.#setMeta("gc_lease_id", "");
  }

  /**
   * Test seam. Awaited between blob verification and the manifest write so a spec can
   * interleave GC with a commit that has already been told its blobs exist — the exact
   * window the lease closes. Production never assigns it; see gc-commit-race.spec.ts.
   */
  testHookAfterVerify?: () => Promise<void>;

  /**
   * `reroot` is the one sanctioned way to commit a snapshot whose parent is NOT the current
   * head: a new root (`parent: null`) that orphans the entire existing chain, which the next
   * GC then deletes. It stays compare-and-set — `expectedHead` must still name the head this
   * caller saw — so a device committing concurrently loses the race rather than its work.
   */
  async commit(
    manifestData: unknown,
    expectedHead: string | null,
    opts: { reroot?: boolean } = {}
  ): Promise<CommitResult> {
    const run = this.#commitChain.then(() =>
      this.#commitSerialized(manifestData, expectedHead, opts.reroot === true)
    );
    this.#commitChain = run.catch(() => {});
    return run;
  }

  async #commitSerialized(
    manifestData: unknown,
    expectedHead: string | null,
    reroot: boolean
  ): Promise<CommitResult> {
    const v = validateManifest(manifestData);
    if (!v.ok) return { ok: false, code: "invalid_manifest", message: v.message };
    const manifest = v.manifest;
    // Checked independently of the parent/head rule, not as an exception to it. Folded
    // together, a reroot whose parent happened to equal `expectedHead` passed as an ordinary
    // child: the client was told its commit succeeded while the history it asked to discard
    // stayed exactly where it was. A request this destructive must never quietly do
    // something else instead.
    if (reroot && manifest.parent !== null) {
      return { ok: false, code: "invalid_manifest", message: "a reroot manifest must have parent null" };
    }
    // Otherwise a snapshot is a child of the head its author saw. A reroot is the one
    // manifest exempt from that, and only by being a root; it stays compare-and-set on
    // `expectedHead` below.
    if (!reroot && manifest.parent !== expectedHead) {
      return { ok: false, code: "invalid_manifest", message: "manifest.parent must equal expectedHead" };
    }

    // Everything from here relies on the bucket not being pruned underneath it — the
    // registry backfill above all, because it lists R2 and then records completion
    // permanently. A manifest GC deleted mid-listing would be missed forever and its id
    // handed back out. So the exclusion is taken BEFORE the backfill, not after it.
    if (this.#gcLeaseUntil() > Date.now()) {
      return { ok: false, code: "gc_busy", message: "garbage collection is running; retry shortly" };
    }
    this.#commitInFlight++;
    try {
      return await this.#commitExclusive(manifest, expectedHead);
    } finally {
      this.#commitInFlight--;
    }
  }

  /** Registry backfill through head advancement, with GC excluded for the whole of it. */
  async #commitExclusive(manifest: Manifest, expectedHead: string | null): Promise<CommitResult> {
    await this.#ensureIdRegistry();
    this.#ensureGcIndexForNewVault();

    const head = this.#storedHead();
    if (head === manifest.id) {
      // The preceding attempt may have advanced durable DO state and then failed while
      // writing the R2 disaster-recovery mirror. A retry is not complete until it repairs
      // that final step too — but only a retry of the SAME snapshot. Re-using the head's ID
      // for different content is an overwrite of published history, not a retry.
      const stored = await this.env.VAULT.get(`manifests/${head}.json`);
      if (stored === null) {
        return {
          ok: false,
          code: "invalid_manifest",
          message: `stored head manifest ${head} is missing; refusing to overwrite it`,
        };
      }
      this.#checkIndexedManifest(head, stored.etag);
      if (canonicalJson(await stored.json()) !== canonicalJson(manifest)) {
        return {
          ok: false,
          code: "duplicate_manifest_id",
          message: `manifest id ${manifest.id} is the current head and holds different content`,
        };
      }
      await this.#writeHeadMirror(head);
      return { ok: true, head };
    }
    if (head !== expectedHead) return { ok: false, code: "stale_head", head };

    // Past the head-retry case, a known ID can only be an attempt to overwrite a snapshot
    // that already exists — or to re-create one GC has deleted, whose ID other retained
    // manifests may still name as a parent. Either forms a chain no walk can terminate.
    // A legacy cut can predate the ID registry itself. Until reconciliation
    // reserves that missing parent, the surviving child's link still names it.
    if (this.#idRegistered(manifest.id) || (this.#meta("gc_tail") === null &&
        this.ctx.storage.sql.exec("SELECT 1 FROM manifest_index WHERE parent = ? LIMIT 1", manifest.id).toArray().length > 0)) {
      return {
        ok: false,
        code: "duplicate_manifest_id",
        message: `manifest id ${manifest.id} has already been used by this vault`,
      };
    }

    return await this.#commitVerified(manifest);
  }

  /** An indexed parent is evidence for both the existence shortcut and the reference
   *  delta. A missing row in an active index is not a pre-index vault. */
  #checkIndexedManifest(id: string, etag: string): boolean {
    const row = this.#chainRow(id);
    if (row === undefined) {
      if (this.#gcIndexReady() || this.#gcIndexMigrating()) {
        throw new Error(`manifest ${id} is missing from the GC index`);
      }
      const registered = this.ctx.storage.sql.exec<{ original_etag: string | null }>(
        "SELECT original_etag FROM manifest_ids WHERE id = ?", id
      ).toArray()[0]?.original_etag;
      if (registered && registered !== etag) throw new Error(`manifest ${id} changed since registration`);
      return false;
    }
    if (row.etag !== etag) throw new Error(`manifest ${id} changed in R2 after it was indexed`);
    return true;
  }

  /** The critical section: blob liveness through head advancement. GC is excluded. */
  async #commitVerified(manifest: Manifest): Promise<CommitResult> {
    let parentHashes = new Set<string>();
    if (manifest.parent !== null) {
      const obj = await this.env.VAULT.get(`manifests/${manifest.parent}.json`);
      if (obj === null) {
        return { ok: false, code: "invalid_manifest", message: `parent manifest ${manifest.parent} not found` };
      }
      const indexed = this.#checkIndexedManifest(manifest.parent, obj.etag);
      const parent: Manifest = await obj.json();
      if (parent.id !== manifest.parent) throw new Error(`stored parent does not identify itself as ${manifest.parent}`);
      // Without a trusted ETag, verify every blob. No delta is recorded until backfill starts.
      if (indexed) parentHashes = new Set(manifestHashes(parent));
    }
    // Normally a handful, so this normally heads them individually — but a first sync and a
    // reroot both parent onto nothing and verify the whole snapshot, which is the shape that
    // exceeded the Worker CPU limit on /api/blobs/check. Same policy, one implementation.
    const newHashes = [...new Set(manifestHashes(manifest))].filter((h) => !parentHashes.has(h));
    const missing = await missingBlobs(this.env, newHashes);
    if (missing.length > 0) return { ok: false, code: "missing_blob", hashes: missing };

    await this.testHookAfterVerify?.();

    const stored = await this.env.VAULT.put(`manifests/${manifest.id}.json`, JSON.stringify(manifest), {
      httpMetadata: { contentType: "application/json" },
    });
    this.ctx.storage.transactionSync(() => {
      this.#recordGcIndex(manifest, parentHashes, stored.uploaded.getTime(), stored.etag);
      if (manifest.parent === null) {
        this.#setMeta("gc_tail", boundary(manifest.id, null));
        // A reroot during migration retires the cursor along with the old chain.
        if (this.#gcIndexMigrating()) this.#finishGcIndex();
      }
      this.#setMeta("head", manifest.id);
    });
    // Mirror for disaster recovery / S3-tool reads. If this throws, the commit is
    // already durable in DO storage; the client's retry hits the idempotent path
    // above and re-attempts the mirror. GC never treats the mirror as a root, so a
    // mirror stuck one snapshot behind cannot make it delete the real head.
    await this.#writeHeadMirror(manifest.id);
    return { ok: true, head: manifest.id };
  }

  async #writeHeadMirror(head: string): Promise<void> {
    await this.env.VAULT.put("head.json", JSON.stringify({ head }), {
      httpMetadata: { contentType: "application/json" },
    });
  }
}

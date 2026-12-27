import { env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { FileEntry } from "../../plugin/src/types";
import { SearchIndex, INDEX_CHUNK, type BlobReader } from "../src/index-store";
import { prepareSearch } from "../src/search";
import type { AgentState } from "../src/agent-state";

/** Runs `body` against a real Durable Object's SQLite, which is the point of these tests. */
async function withIndex<T>(body: (index: SearchIndex, sql: SqlStorage) => Promise<T> | T): Promise<T> {
  const id = `idx-${Math.random().toString(36).slice(2)}`;
  return runInDurableObject(env.AGENT.getByName(id), (instance: AgentState, state) => {
    const index = new SearchIndex(state.storage.sql);
    return body(index, state.storage.sql);
  });
}

/** An index key: one head under one policy fingerprint. */
const k = (head: string, policy = "P1") => ({ head, policy });

const entry = (hash: string, opts: { size?: number; mtime?: number } = {}): FileEntry => ({
  h: hash,
  size: opts.size ?? 100,
  mtime: opts.mtime ?? 1_754_000_000_000,
  lines: 3,
});

/** Serves note text by hash, and counts what was actually fetched. */
function reader(contents: Record<string, string>): BlobReader & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    read: async (e: FileEntry) => {
      reads.push(e.h);
      const text = contents[e.h];
      if (text === undefined) throw new Error(`no blob ${e.h}`);
      return new TextEncoder().encode(text);
    },
  };
}

describe("search index", () => {
  it("builds from a snapshot and answers a query with no further reads", async () => {
    await withIndex(async (index) => {
      const files = { "a.md": entry("h1"), "Projects/b.md": entry("h2") };
      const blobs = reader({ h1: "alpha\nbeta gamma\n", h2: "# Project\n\ngamma delta\n" });

      expect(await index.catchUp(blobs, k("HEAD1"), files)).toBe(true);
      expect(index.isCurrent(k("HEAD1"))).toBe(true);
      expect(blobs.reads.length).toBe(2);

      const result = index.query(prepareSearch("gamma", { maxResults: 10 }));
      expect(result.hits.map((h) => `${h.path}:${h.line}`).sort()).toEqual(["Projects/b.md:3", "a.md:2"]);
      // Answering came out of SQLite; nothing else was fetched.
      expect(blobs.reads.length).toBe(2);
    });
  });

  it("re-reads only what changed when the head moves", async () => {
    await withIndex(async (index) => {
      const blobs = reader({ h1: "one\n", h2: "two\n", h2b: "two, revised\n" });
      await index.catchUp(blobs, k("HEAD1"), { "a.md": entry("h1"), "b.md": entry("h2") });
      blobs.reads.length = 0;

      // Only b.md changed.
      expect(await index.catchUp(blobs, k("HEAD2"), { "a.md": entry("h1"), "b.md": entry("h2b") })).toBe(true);
      expect(blobs.reads).toEqual(["h2b"]);
      expect(index.query(prepareSearch("revised", { maxResults: 10 })).hits[0].path).toBe("b.md");
      expect(index.query(prepareSearch("two\n", { maxResults: 10 })).hits.length).toBe(0);
    });
  });

  it("drops a note that left the vault, so it stops answering searches", async () => {
    await withIndex(async (index) => {
      const blobs = reader({ h1: "keep me\n", h2: "delete me\n" });
      await index.catchUp(blobs, k("HEAD1"), { "a.md": entry("h1"), "gone.md": entry("h2") });
      expect(index.query(prepareSearch("delete me", { maxResults: 10 })).hits.length).toBe(1);

      await index.catchUp(blobs, k("HEAD2"), { "a.md": entry("h1") });
      expect(index.query(prepareSearch("delete me", { maxResults: 10 })).hits.length).toBe(0);
      expect(index.status().rows).toBe(1);
    });
  });

  // A first build over a real vault is hundreds of fetches. Doing it in one request is how a
  // Worker dies; the honest alternative is to converge and to never claim to be current early.
  it("bounds work per call and refuses to claim currency until it is complete", async () => {
    await withIndex(async (index) => {
      const files: Record<string, FileEntry> = {};
      const contents: Record<string, string> = {};
      for (let i = 0; i < INDEX_CHUNK + 5; i++) {
        files[`n${i}.md`] = entry(`h${i}`, { mtime: 1_754_000_000_000 + i });
        contents[`h${i}`] = `note ${i}\nneedle\n`;
      }
      const blobs = reader(contents);

      expect(await index.catchUp(blobs, k("HEAD1"), files)).toBe(false);
      expect(blobs.reads.length).toBe(INDEX_CHUNK);
      // Half-built, so it must not answer as though it described the head.
      expect(index.isCurrent(k("HEAD1"))).toBe(false);
      expect(index.status().head).toBeNull();

      expect(await index.catchUp(blobs, k("HEAD1"), files)).toBe(true);
      expect(index.isCurrent(k("HEAD1"))).toBe(true);
      expect(index.status().rows).toBe(INDEX_CHUNK + 5);
    });
  });

  it("survives an unreadable blob instead of stalling on it forever", async () => {
    await withIndex(async (index) => {
      const blobs = reader({ h1: "fine\n" });
      const files = { "broken.md": entry("missing", { mtime: 2e12 }), "a.md": entry("h1") };
      for (let i = 0; i < 2; i++) {
        expect(await index.catchUp(blobs, k("HEAD1"), files, { budget: 1 })).toBe(false);
        expect(index.isCurrent(k("HEAD1"))).toBe(false);
      }
      expect(blobs.reads).toEqual(["missing", "h1"]);
      expect(index.status().pending).toBe(1);
      expect(index.query(prepareSearch("fine", { maxResults: 10 })).hits.length).toBe(1);
      const retry = reader({ missing: "recovered" });
      expect(await index.catchUp(retry, k("HEAD1"), files)).toBe(true);
      expect(retry.reads).toEqual(["missing"]);
      expect(index.query(prepareSearch("recovered", { maxResults: 10 })).hits[0].path).toBe("broken.md");
    });
  });

  it("treats a query's wildcards as literal text", async () => {
    await withIndex(async (index) => {
      const blobs = reader({ h1: "100% sure\n", h2: "nothing special\n" });
      await index.catchUp(blobs, k("HEAD1"), { "a.md": entry("h1"), "b.md": entry("h2") });
      // Unescaped, `%` in a LIKE pattern matches everything and both notes would come back.
      expect(index.query(prepareSearch("100%", { maxResults: 10 })).hits.map((h) => h.path)).toEqual(["a.md"]);
      expect(index.query(prepareSearch("_", { maxResults: 10 })).hits.length).toBe(0);
    });
  });

  it("filters by folder and glob", async () => {
    await withIndex(async (index) => {
      const blobs = reader({ h1: "shared word\n", h2: "shared word\n" });
      await index.catchUp(blobs, k("HEAD1"), { "Daily/a.md": entry("h1"), "Projects/b.md": entry("h2") });
      expect(index.query(prepareSearch("shared", { folder: "Daily", maxResults: 10 })).hits.map((h) => h.path)).toEqual(["Daily/a.md"]);
      expect(index.query(prepareSearch("shared", { glob: /^Projects\/.*$/, maxResults: 10 })).hits.map((h) => h.path)).toEqual([
        "Projects/b.md",
      ]);
    });
  });

  it("skips binary and oversized files, as the scan would", async () => {
    await withIndex(async (index) => {
      const blobs = reader({ h1: "text\n", h2: "binary\n", h3: "huge\n" });
      await index.catchUp(blobs, k("HEAD1"), {
        "a.md": entry("h1"),
        "image.png": entry("h2"),
        "big.md": entry("h3", { size: 10 * 1024 * 1024 }),
      });
      expect(index.status().rows).toBe(1);
      expect(blobs.reads).toEqual(["h1"]);
    });
  });

  it("is droppable, and rebuilds from the vault afterwards", async () => {
    await withIndex(async (index) => {
      const blobs = reader({ h1: "recoverable\n" });
      const files = { "a.md": entry("h1") };
      await index.catchUp(blobs, k("HEAD1"), files);
      expect(index.status().rows).toBe(1);

      index.drop();
      expect(index.status()).toMatchObject({ head: null, rows: 0 });
      expect(index.isCurrent(k("HEAD1"))).toBe(false);

      // Nothing was lost: everything it held is still in the vault.
      await index.catchUp(blobs, k("HEAD1"), files);
      expect(index.query(prepareSearch("recoverable", { maxResults: 10 })).hits.length).toBe(1);
    });
  });

  it("is current only for the same head under the same policy, compared as fields", async () => {
    await withIndex(async (index) => {
      const blobs = reader({ h1: "one\n" });
      await index.catchUp(blobs, k("HEAD1", "P|Q"), { "a.md": entry("h1") });
      expect(index.isCurrent(k("HEAD1", "P|Q"))).toBe(true);
      // The joined string "HEAD1|P|Q" would have matched both of these.
      expect(index.isCurrent({ head: "HEAD1|P", policy: "Q" })).toBe(false);
      expect(index.isCurrent(k("HEAD1", "P"))).toBe(false);
    });
  });

  it("keeps its rows for the same policy and drops them for any other", async () => {
    await withIndex(async (index, sql) => {
      const blobs = reader({ h1: "one\n", h2: "two\n" });
      const files = { "a.md": entry("h1"), "b.md": entry("h2") };
      await index.catchUp(blobs, k("HEAD1", "P1"), files);
      index.retainPolicy("P1");
      expect(index.status().rows).toBe(2);
      expect(index.isCurrent(k("HEAD1", "P1"))).toBe(true);

      index.retainPolicy("P2");
      expect(index.status()).toEqual({ head: null, rows: 0, pending: 0 });

      // Rows left by an index that recorded no policy (the joined-key format) are of unknown
      // policy, so they go too.
      sql.exec("DELETE FROM index_meta WHERE k = 'policy'");
      sql.exec("INSERT INTO notes (path, hash, content, folded) VALUES ('old.md', 'h9', 'legacy', 'legacy')");
      sql.exec("INSERT INTO index_meta (k, v) VALUES ('head', 'HEAD1|P2')");
      index.retainPolicy("P2");
      expect(index.status().rows).toBe(0);
    });
  });

  /** Serves `contents`, but holds the fetch of `held` open until `release()` is called. */
  function heldReader(contents: Record<string, string>, held: string) {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (started = resolve));
    const reader: BlobReader = {
      read: async (e: FileEntry) => {
        if (e.h === held) {
          started();
          await gate;
        }
        return new TextEncoder().encode(contents[e.h] ?? "");
      },
    };
    return { reader, release, reached };
  }

  // The interleaving: one head, the policy narrows while a build under the wider one is
  // waiting on a blob, and a newer build under the narrow one finishes first.
  it("never lets a build superseded mid-fetch insert an excluded row or stamp the head", async () => {
    await withIndex(async (index) => {
      // The excluded note is the newest, so the old build fetches it first and is held there.
      const wide = {
        "Secret.md": entry("hs", { mtime: 2_000_000_000_000 }),
        "Welcome.md": entry("hw"),
      };
      const narrow = { "Welcome.md": entry("hw") };
      const contents = { hs: "meet the informant\n", hw: "welcome\n" };
      const old = heldReader(contents, "hs");

      const superseded = index.catchUp(old.reader, k("H", "P1"), wide);
      await old.reached;
      expect(await index.catchUp(reader(contents), k("H", "P2"), narrow)).toBe(true);
      old.release();

      const finished = await superseded;
      expect(index.query(prepareSearch("informant", { maxResults: 10 })).hits).toEqual([]);
      expect(finished).toBe(false);
      expect(index.status().rows).toBe(1);
      expect(index.isCurrent(k("H", "P2"))).toBe(true);
      expect(index.isCurrent(k("H", "P1"))).toBe(false);
      // The sweep that runs after every tool keeps the P2 rows, and still nothing excluded.
      index.retainPolicy("P2");
      expect(index.query(prepareSearch("informant", { maxResults: 10 })).hits).toEqual([]);
    });
  });

  it("never lets a build in flight across a drop write anything afterwards", async () => {
    await withIndex(async (index) => {
      const files = { "Secret.md": entry("hs", { mtime: 2_000_000_000_000 }), "Welcome.md": entry("hw") };
      const held = heldReader({ hs: "meet the informant\n", hw: "welcome\n" }, "hs");
      const inFlight = index.catchUp(held.reader, k("H", "P1"), files);
      await held.reached;
      // Another tool saw the policy move to P2; no build of its own, just the sweep.
      index.retainPolicy("P2");
      held.release();

      const finished = await inFlight;
      expect(index.status()).toEqual({ head: null, rows: 0, pending: 0 });
      expect(finished).toBe(false);
    });
  });

  it("withdraws the previous stamp before changing the first row", async () => {
    await withIndex(async (index) => {
      const files = { "a.md": entry("old") };
      await index.catchUp(reader({ old: "old" }), k("old"), files);
      const held = heldReader({ newer: "new" }, "newer");
      const building = index.catchUp(held.reader, k("new"), { "b.md": entry("newer") });
      await held.reached;
      const current = index.isCurrent(k("old"));
      held.release();
      await building;
      expect(current).toBe(false);
      expect(index.isCurrent(k("new"))).toBe(true);
    });
  });

  it("discards legacy rows and remembers pending work across a restart", async () => {
    await withIndex(async (_, sql) => {
      sql.exec(`
        DROP TABLE notes;
        CREATE TABLE notes (path TEXT PRIMARY KEY, hash TEXT NOT NULL, content TEXT NOT NULL);
        INSERT INTO notes VALUES ('a.md', 'h1', '');
        DELETE FROM index_meta;
        INSERT INTO index_meta VALUES ('head', 'old'), ('policy', 'P1');
      `);
      const fresh = new SearchIndex(sql);
      expect(fresh.isCurrent(k("old"))).toBe(false);
      const files = { "a.md": entry("h1"), "b.md": entry("h2") };
      await fresh.catchUp(reader({ h1: "one" }), k("old"), files, { budget: 1 });
      expect(new SearchIndex(sql).status()).toEqual({ head: null, rows: 1, pending: 1 });
    });
  });

  it("reports how many notes it still owes the current snapshot", async () => {
    await withIndex(async (index) => {
      const files = { "a.md": entry("h1"), "b.md": entry("h2") };
      const blobs = reader({ h1: "one\n", h2: "two\n" });
      expect(index.status(files).pending).toBe(2);
      await index.catchUp(blobs, k("HEAD1"), files);
      expect(index.status(files).pending).toBe(0);
    });
  });
});

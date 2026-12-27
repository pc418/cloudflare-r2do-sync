import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { runGc } from "../src/gc";
import type { Manifest } from "../src/manifest";
import {
  ADMIN,
  BASE,
  authed,
  commit,
  makeManifest,
  makeManifestV2,
  mintToken,
  sha256hex,
  setUploads,
  ulid,
} from "./helpers";
import type { VaultLock } from "../src/vault-lock";

const DAY = 24 * 60 * 60 * 1000;

let token: string;

beforeEach(async () => {
  ({ token } = await mintToken("gc-tester"));
});

/** Seeded straight into the bucket: GC reads objects, and an upload needs no commit. */
async function seedBlob(content: string): Promise<string> {
  const h = await sha256hex(content);
  await env.VAULT.put(`blobs/${h}`, content);
  return h;
}

/**
 * Publishes a snapshot the way a device does. GC roots at the Durable Object now, so tests
 * have to establish the head through the authority rather than by writing the mirror.
 */
async function publish(m: Manifest, expectedHead: string | null, opts: { reroot?: boolean } = {}): Promise<string> {
  const res = await commit(token, m, expectedHead, opts);
  if (res.status !== 200) throw new Error(`commit failed: ${res.status} ${await res.text()}`);
  return m.id;
}

function manifest(id: string, parent: string | null, createdAt: number, files: Record<string, string>): Manifest {
  return {
    v: 1,
    id,
    parent,
    device: "gc-test",
    createdAt: new Date(createdAt).toISOString(),
    files: Object.fromEntries(Object.entries(files).map(([p, h]) => [p, { h, size: 1, mtime: createdAt }])),
  };
}

describe("runGc", () => {
  it("no committed head → no-op with zero counts", async () => {
    const report = await runGc(env, { now: Date.now(), minAgeMs: 0 });
    expect(report.skipped).toBe("no_head");
    expect(report.deletedManifests).toBe(0);
    expect(report.deletedBlobs).toBe(0);
  });

  // What "Rebuild remote history" actually buys: the new root is the whole chain, so every
  // earlier snapshot is off-chain and the blobs only they referenced stop being live. This is
  // also why the UI must say the purge completes at the next GC run, not at the click.
  it("collects the chain a reroot orphaned, keeping blobs the new root still names", async () => {
    const now = Date.now() + 10 * DAY;
    const shared = await seedBlob("still in the vault");
    const secret = await seedBlob("the thing being purged");
    const old1 = manifest(ulid(now - 5 * DAY), null, now - 5 * DAY, { "a.md": shared, "s.md": secret });
    const old2 = manifest(ulid(now - 4 * DAY), old1.id, now - 4 * DAY, { "a.md": shared, "s.md": secret });
    const root = manifest(ulid(now - 3 * DAY), null, now - 3 * DAY, { "a.md": shared });
    await publish(old1, null);
    await publish(old2, old1.id);
    await publish(root, old2.id, { reroot: true });

    const report = await runGc(env, { now, minAgeMs: 0 });

    expect(report.retainedManifests).toBe(1);
    expect(report.deletedManifests).toBe(2);
    expect(await env.VAULT.head(`manifests/${old1.id}.json`)).toBeNull();
    expect(await env.VAULT.head(`manifests/${old2.id}.json`)).toBeNull();
    expect(await env.VAULT.head(`manifests/${root.id}.json`)).not.toBeNull();
    // The purged content is gone; content the new root still names survives.
    expect(await env.VAULT.head(`blobs/${secret}`)).toBeNull();
    expect(await env.VAULT.head(`blobs/${shared}`)).not.toBeNull();
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance: VaultLock, state) => {
      expect(
        state.storage.sql.exec<{ id: string }>("SELECT id FROM manifest_index ORDER BY id").toArray()
      ).toEqual([{ id: root.id }]);
      expect(
        state.storage.sql.exec<{ id: string }>("SELECT id FROM manifest_ids ORDER BY id").toArray()
      ).toHaveLength(3);
    });
  });

  it("missing head manifest aborts without deleting anything", async () => {
    const now = Date.now() + 2 * DAY;
    const orphan = await seedBlob("must survive a broken head");
    const live = await seedBlob("head content");
    const m = manifest(ulid(now - DAY), null, now - DAY, { "a.md": live });
    await publish(m, null);
    await env.VAULT.delete(`manifests/${m.id}.json`);

    await expect(runGc(env, { now, minAgeMs: 0 })).rejects.toThrow(`head manifest ${m.id} is missing`);
    expect(await env.VAULT.head(`blobs/${orphan}`)).not.toBeNull();
  });

  /**
   * The regression this rule exists for. A commit advances durable DO state and *then*
   * mirrors the head to R2; that last write can fail on its own. Rooting the walk at the
   * mirror made the real head garbage — GC would delete the current snapshot and every blob
   * only it referenced, while the Durable Object still served that id as the head.
   */
  it("roots at the Durable Object, so a mirror left one snapshot behind deletes nothing live", async () => {
    const now = Date.now() + 40 * DAY;
    const oldT = now - 100 * DAY;
    const first = await seedBlob("first snapshot content");
    const latest = await seedBlob("content only the newest snapshot names");

    const m1 = manifest(ulid(oldT), null, oldT, { "a.md": first });
    const m2 = manifest(ulid(oldT + 1000), m1.id, oldT + 1000, { "a.md": first, "b.md": latest });
    await publish(m1, null);
    await publish(m2, m1.id);
    // Exactly what a failed mirror write leaves behind.
    await env.VAULT.put("head.json", JSON.stringify({ head: m1.id }));

    await setUploads([m1.id, m2.id]);
    const report = await runGc(env, { now, keepCount: 1, keepDays: 30, minAgeMs: 0 });

    expect(report.retainedManifests).toBe(1);
    expect(await env.VAULT.head(`manifests/${m2.id}.json`)).not.toBeNull();
    expect(await env.VAULT.head(`blobs/${latest}`)).not.toBeNull();
    // ...and the stale mirror is repaired on the way past, so recovery tooling agrees again.
    const mirror = await env.VAULT.get("head.json");
    expect(await mirror!.json()).toEqual({ head: m2.id });
  });

  it("keeps the retained chain and its blobs, deletes expired manifests and orphaned blobs", async () => {
    // Retention age comes from R2's upload time, not the manifest's own `createdAt`, so the
    // logical clock has to run past `keepDays` for anything to count as expired.
    const now = Date.now() + 100 * DAY;
    const oldT = now - 100 * DAY;
    const newT = now - 1 * DAY;

    const liveBlob = await seedBlob("still referenced");
    const oldOnlyBlob = await seedBlob("only in expired manifest");
    const orphanBlob = await seedBlob("referenced by nothing");

    // chain: mOld (expired, beyond keepCount) <- m1 <- m2 (head)
    const mOld = manifest(ulid(oldT), null, oldT, { "old.md": oldOnlyBlob });
    const m1 = manifest(ulid(newT - 1000), mOld.id, newT - 1000, { "a.md": liveBlob });
    const m2 = manifest(ulid(newT), m1.id, newT, { "a.md": liveBlob });
    await publish(mOld, null);
    await publish(m1, mOld.id);
    await publish(m2, m1.id);

    await setUploads([mOld.id, m1.id, m2.id]);
    const report = await runGc(env, { now, keepCount: 2, keepDays: 30, minAgeMs: 0 });

    expect(report.retainedManifests).toBe(2);
    expect(report.deletedManifests).toBe(1);
    expect(await env.VAULT.head(`manifests/${m2.id}.json`)).not.toBeNull();
    expect(await env.VAULT.head(`manifests/${m1.id}.json`)).not.toBeNull();
    expect(await env.VAULT.head(`manifests/${mOld.id}.json`)).toBeNull();

    expect(await env.VAULT.head(`blobs/${liveBlob}`)).not.toBeNull();
    expect(await env.VAULT.head(`blobs/${oldOnlyBlob}`)).toBeNull();
    expect(await env.VAULT.head(`blobs/${orphanBlob}`)).toBeNull();
    expect(report.deletedBlobs).toBe(2);
  });

  it("keeps old manifests when they are within keepCount (latest N always survive)", async () => {
    const now = Date.now() + 2 * DAY;
    const oldT = now - 100 * DAY;

    const blob = await seedBlob("ancient but retained");
    const m1 = manifest(ulid(oldT - 1000), null, oldT - 1000, { "a.md": blob });
    const m2 = manifest(ulid(oldT), m1.id, oldT, { "a.md": blob });
    await publish(m1, null);
    await publish(m2, m1.id);

    const report = await runGc(env, { now, keepCount: 50, keepDays: 30, minAgeMs: 0 });
    expect(report.retainedManifests).toBe(2);
    expect(report.deletedManifests).toBe(0);
    expect(await env.VAULT.head(`blobs/${blob}`)).not.toBeNull();
  });

  it("traces liveness through encrypted manifests (blobs[] is the only readable reference)", async () => {
    // Past keepDays in logical time, so the older snapshot expires on its upload age.
    const now = Date.now() + 100 * DAY;
    const newT = now - 1 * DAY;
    const oldT = now - 100 * DAY;

    const live = await seedBlob("live ciphertext");
    const dropped = await seedBlob("ciphertext only in the expired snapshot");

    const old = makeManifestV2({
      id: ulid(oldT),
      blobs: [dropped],
      createdAt: new Date(oldT).toISOString(),
    });
    const head = makeManifestV2({
      id: ulid(newT),
      parent: old.id,
      blobs: [live],
      createdAt: new Date(newT).toISOString(),
    });
    await publish(old, null);
    await publish(head, old.id);

    await setUploads([old.id, head.id]);
    const report = await runGc(env, { now, keepCount: 1, keepDays: 30, minAgeMs: 0 });

    expect(report.retainedBlobs).toBe(1);
    expect(await env.VAULT.head(`blobs/${live}`)).not.toBeNull();
    expect(await env.VAULT.head(`blobs/${dropped}`)).toBeNull();
  });

  it("minAge guard: recently uploaded objects are never deleted even if unreferenced", async () => {
    const now = Date.now() + 2 * DAY;
    const orphan = await seedBlob("fresh orphan"); // uploaded "now" in real time

    const blob = await seedBlob("live");
    const m = manifest(ulid(now - 1000), null, now - 1000, { "a.md": blob });
    await publish(m, null);

    // minAge of 30 days: everything in the bucket is younger than that in real time
    const report = await runGc(env, { now, keepCount: 50, keepDays: 30, minAgeMs: 30 * DAY });
    expect(report.deletedBlobs).toBe(0);
    expect(await env.VAULT.head(`blobs/${orphan}`)).not.toBeNull();
  });

  it("reports a clean run rather than a skip", async () => {
    const blob = await seedBlob("anything");
    const m = makeManifest({ files: { "a.md": { h: blob } } });
    await publish(m, null);
    const report = await runGc(env, { now: Date.now(), minAgeMs: 0 });
    expect(report.skipped).toBeNull();
  });

  /**
   * Indexing a vault that predates the index means reading every manifest still on its chain
   * — on a real vault a hundred-odd objects and tens of megabytes. A request cannot pay for
   * that, and the commit path is a request, so the migration belongs to the scheduled sweep.
   */
  it("leaves pre-index history to the scheduled sweep instead of walking it inside a commit", async () => {
    const now = Date.now() + 10 * DAY;
    const kept = await seedBlob("still referenced");
    const dropped = await seedBlob("only in the older snapshot");
    const legacy1 = manifest(ulid(Date.now() - 2 * DAY), null, Date.now() - 2 * DAY, {
      "a.md": kept,
      "b.md": dropped,
    });
    const legacy2 = manifest(ulid(Date.now() - DAY), legacy1.id, Date.now() - DAY, { "a.md": kept });
    // History exactly as an older deployment left it: objects in R2, an authoritative head in
    // the Durable Object, and no reference index.
    await env.VAULT.put(`manifests/${legacy1.id}.json`, JSON.stringify(legacy1));
    await env.VAULT.put(`manifests/${legacy2.id}.json`, JSON.stringify(legacy2));
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance: VaultLock, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", legacy2.id);
    });

    const next = manifest(ulid(), legacy2.id, Date.now(), { "a.md": kept });
    await publish(next, legacy2.id);
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance: VaultLock, state) => {
      expect(
        state.storage.sql
          .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'gc_index_backfilled'")
          .toArray()
      ).toEqual([]);
      expect(state.storage.sql.exec("SELECT id FROM manifest_index").toArray()).toEqual([]);
    });

    expect((await runGc(env, { now, keepCount: 3 })).retainedManifests).toBe(3);
    await setUploads([legacy1.id, legacy2.id, next.id]);
    const report = await runGc(env, { now, minAgeMs: 0, keepCount: 1, keepDays: 0 });

    expect(report.skipped).toBeNull();
    expect(report.retainedManifests).toBe(1);
    expect(report.deletedManifests).toBe(2);
    expect(report.deletedBlobs).toBe(1);
    expect(await env.VAULT.head(`blobs/${kept}`)).not.toBeNull();
    expect(await env.VAULT.head(`blobs/${dropped}`)).toBeNull();
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance: VaultLock, state) => {
      expect(
        state.storage.sql
          .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'gc_index_backfilled'")
          .toArray()
      ).toEqual([{ value: "1" }]);
      expect(
        state.storage.sql.exec<{ id: string }>("SELECT id FROM manifest_index").toArray()
      ).toEqual([{ id: next.id }]);
      expect(
        state.storage.sql.exec<{ hash: string }>("SELECT hash FROM current_blob_refs").toArray()
      ).toEqual([{ hash: kept }]);
    });
  });

  /**
   * A device keeps committing while the migration runs one bounded step per call. A commit
   * that landed between two steps used to get no index row, and the first commit after the
   * migration then left a hole the sweep read as the end of history — deleting every older
   * snapshot and the blobs the head still referenced.
   */
  it("indexes commits that land between migration steps, so the sweep keeps their history", async () => {
    const now = Date.now() + 10 * DAY;
    const a = await seedBlob("in every snapshot");
    const b = await seedBlob("introduced mid-migration");
    const l1 = manifest(ulid(Date.now() - 3 * DAY), null, Date.now() - 3 * DAY, { "a.md": a });
    const l2 = manifest(ulid(Date.now() - 2 * DAY), l1.id, Date.now() - 2 * DAY, { "a.md": a });
    const l3 = manifest(ulid(Date.now() - DAY), l2.id, Date.now() - DAY, { "a.md": a });
    for (const m of [l1, l2, l3]) await env.VAULT.put(`manifests/${m.id}.json`, JSON.stringify(m));
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance: VaultLock, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", l3.id);
    });

    expect(await lock.advanceGcIndex({ maxManifests: 1 })).toMatchObject({ done: false });
    const m1 = manifest(ulid(), l3.id, Date.now(), { "a.md": a, "b.md": b });
    await publish(m1, l3.id);
    for (let i = 0; !(await lock.advanceGcIndex({ maxManifests: 1 })).done; i++) {
      if (i > 10) throw new Error("index walk did not converge");
    }
    const m2 = manifest(ulid(), m1.id, Date.now(), { "a.md": a, "b.md": b });
    await publish(m2, m1.id);

    const report = await runGc(env, { now, minAgeMs: 0, keepCount: 100, keepDays: 30 });

    expect(report.skipped).toBeNull();
    expect(report.deletedManifests).toBe(0);
    expect(report.retainedManifests).toBe(5);
    expect(await env.VAULT.head(`blobs/${b}`)).not.toBeNull();
    await runInDurableObject(lock, (_instance: VaultLock, state) => {
      const refs = state.storage.sql.exec<{ hash: string }>("SELECT hash FROM current_blob_refs").toArray();
      expect(refs.map((r) => r.hash).sort()).toEqual([a, b].sort());
    });
  });

  /**
   * An index with a hole already in it — left by the bug above, or anything else — must not
   * be swept against, and must not wedge GC either: the sweep deletes nothing, throws the
   * index away, and the following runs rebuild it from the chain.
   */
  it("refuses to sweep past a snapshot R2 still holds but the index lacks, then rebuilds", async () => {
    const now = Date.now() + 10 * DAY;
    const a = await seedBlob("kept");
    const c1 = manifest(ulid(Date.now() - 3 * DAY), null, Date.now() - 3 * DAY, { "a.md": a });
    const c2 = manifest(ulid(Date.now() - 2 * DAY), c1.id, Date.now() - 2 * DAY, { "a.md": a });
    const c3 = manifest(ulid(Date.now() - DAY), c2.id, Date.now() - DAY, { "a.md": a });
    await publish(c1, null);
    await publish(c2, c1.id);
    await publish(c3, c2.id);
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance: VaultLock, state) => {
      state.storage.sql.exec("DELETE FROM manifest_index WHERE id = ?", c2.id);
    });

    const holed = await runGc(env, { now, minAgeMs: 0, keepCount: 1, keepDays: 0 });
    expect(holed.skipped).toBe("index_rebuilding");
    expect(holed.deletedManifests).toBe(0);
    for (const m of [c1, c2, c3]) expect(await env.VAULT.head(`manifests/${m.id}.json`)).not.toBeNull();

    // The next run rebuilds and sweeps against a complete index: c2 is dense-tier history now.
    const rebuilt = await runGc(env, { now, minAgeMs: 0, keepCount: 100, keepDays: 30, indexChunk: 100 });
    expect(rebuilt.skipped).toBeNull();
    expect(rebuilt.retainedManifests).toBe(3);
    expect(rebuilt.deletedManifests).toBe(0);
  });

  it("rebuilds rather than wedging when the hole is the head itself", async () => {
    // What the old migration left when a commit landed between steps and none followed: the
    // head is in R2, the index is marked complete, and the head has no row.
    const now = Date.now() + 10 * DAY;
    const a = await seedBlob("kept");
    const c1 = manifest(ulid(Date.now() - 2 * DAY), null, Date.now() - 2 * DAY, { "a.md": a });
    const c2 = manifest(ulid(Date.now() - DAY), c1.id, Date.now() - DAY, { "a.md": a });
    await publish(c1, null);
    await publish(c2, c1.id);
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance: VaultLock, state) => {
      state.storage.sql.exec("DELETE FROM manifest_index WHERE id = ?", c2.id);
    });

    const holed = await runGc(env, { now, minAgeMs: 0, keepCount: 1, keepDays: 0 });
    expect(holed.skipped).toBe("index_rebuilding");
    expect(holed.deletedManifests).toBe(0);

    const rebuilt = await runGc(env, { now, minAgeMs: 0, keepCount: 100, keepDays: 30, indexChunk: 100 });
    expect(rebuilt.skipped).toBeNull();
    expect(rebuilt.retainedManifests).toBe(2);
  });

  it("does not trust a disconnected index row when resuming at a legacy break", async () => {
    const h = await seedBlob("only the disconnected ancestor holds this");
    const a = makeManifest({ files: { note: { h } } });
    const missing = makeManifest({ parent: a.id, files: {} });
    const cursor = makeManifest({ parent: missing.id, files: {} });
    const head = makeManifest({ parent: cursor.id, files: {} });
    const older = await env.VAULT.put(`manifests/${a.id}.json`, JSON.stringify(a));
    if (older === null) throw new Error("failed to seed disconnected ancestor");
    for (const m of [cursor, head]) await env.VAULT.put(`manifests/${m.id}.json`, JSON.stringify(m));
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", head.id);
    });
    expect(await lock.advanceGcIndex({ maxManifests: 1 })).toMatchObject({ done: false, cursor: cursor.id });
    // A surviving row beyond the break is not evidence that the head walk visited it.
    await runInDurableObject(lock, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO manifest_index (id, parent, uploaded_at, etag) VALUES (?, NULL, ?, ?)",
        a.id, older.uploaded.getTime(), older.etag
      );
    });

    await expect.soft(runGc(env, { now: Date.now() + 2 * DAY })).rejects.toThrow(a.id);
    expect.soft(await env.VAULT.head(`manifests/${a.id}.json`)).not.toBeNull();
    expect.soft(await env.VAULT.head(`blobs/${h}`)).not.toBeNull();
    expect((await lock.listHistory(10)).complete).toBe(false);
  });

  it.each(["index", "sweep"])("validates an old Worker's unfinished migration before completion (%s)", async (route) => {
    const h = await seedBlob("kept by the old root");
    const root = makeManifest({ files: { note: { h } } });
    const head = makeManifest({ parent: root.id, files: {} });
    for (const m of [root, head]) await env.VAULT.put(`manifests/${m.id}.json`, JSON.stringify(m));
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", head.id);
    });
    expect(await lock.advanceGcIndex({ maxManifests: 1 })).toMatchObject({ done: false, cursor: root.id });
    // The older Worker checkpointed the delta and cursor, but wrote no receipts.
    await runInDurableObject(lock, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM manifest_ids");
      state.storage.sql.exec("INSERT INTO manifest_ids (id, first_seen) SELECT id, created_at FROM manifest_index");
    });
    const orphan = await seedBlob("not retained");
    const opts = { now: Date.now() + 2 * DAY, indexChunk: 1 };
    if (route === "index") {
      const step = await SELF.fetch(`${BASE}/api/gc/index?manifests=1`, authed(ADMIN, { method: "POST" }));
      expect(step.status).toBe(200);
      expect(await step.json()).toMatchObject({ done: false });
    } else {
      expect((await runGc(env, opts)).skipped).toBe("index_backfilling");
    }
    expect((await runGc(env, opts)).skipped).toBe("index_backfilling");
    expect(await env.VAULT.head(`blobs/${orphan}`)).not.toBeNull();
    expect((await runGc(env, opts)).deletedBlobs).toBe(1);
    expect(await env.VAULT.head(`blobs/${h}`)).not.toBeNull();
    expect(await env.VAULT.head(`blobs/${orphan}`)).toBeNull();
  });

  it.each([false, true])("refuses a legacy broken ordinary link beside a harmless extra (already indexed: %s)", async (ready) => {
    const h = await seedBlob("only older history names me");
    const a = makeManifest({ files: { note: { h } } });
    const b = makeManifest({ parent: a.id, files: {} });
    const c = makeManifest({ parent: b.id, files: {} });
    for (const m of [a, b, c]) await publish(m, m.parent);
    await env.VAULT.delete(`manifests/${b.id}.json`);
    const extra = makeManifest({ parent: c.id, files: {} });
    await env.VAULT.put(`manifests/${extra.id}.json`, JSON.stringify(extra));
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'gc_tail'");
      state.storage.sql.exec("DELETE FROM manifest_ids");
      state.storage.sql.exec("DELETE FROM manifest_index WHERE id = ?", b.id);
      if (!ready) state.storage.sql.exec("DELETE FROM meta WHERE key = 'gc_index_backfilled'");
    });
    await expect(runGc(env, { now: Date.now() + 2 * DAY })).rejects.toThrow(a.id);
    expect(await env.VAULT.head(`manifests/${extra.id}.json`)).not.toBeNull();
    expect(await env.VAULT.head(`manifests/${a.id}.json`)).not.toBeNull();
    expect(await env.VAULT.head(`blobs/${h}`)).not.toBeNull();
  });

  it.each([false, true])("automatically reconciles a legacy flat cut (already indexed: %s)", async (ready) => {
    const a = makeManifest({ files: {} });
    const b = makeManifest({ parent: a.id, files: {} });
    await publish(a, null);
    await publish(b, a.id);
    await env.VAULT.delete(`manifests/${a.id}.json`);
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'gc_tail'");
      state.storage.sql.exec("DELETE FROM manifest_ids");
      state.storage.sql.exec("DELETE FROM manifest_index WHERE id = ?", a.id);
      if (!ready) state.storage.sql.exec("DELETE FROM meta WHERE key = 'gc_index_backfilled'");
    });
    await seedBlob("garbage");
    const opts = { now: Date.now() + 2 * DAY };
    expect((await runGc(env, opts)).deletedBlobs).toBe(1);
    expect(await lock.listHistory(10, { before: b.id })).toEqual({ entries: [], complete: true });
    await runInDurableObject(lock, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'gc_index_backfilled'");
    });
    expect((await runGc(env, opts)).skipped).toBeNull();
    expect((await lock.listHistory(10)).complete).toBe(true);
  });

  it("reconciles an interrupted commit on a pre-index flat cut and ages the extra normally", async () => {
    const h = await seedBlob("unpublished");
    const head = makeManifest({ parent: ulid(), files: {} });
    const extra = makeManifest({ id: ulid(1), parent: head.id, files: { note: { h } } });
    // The extra has both the earlier ID and the earlier upload, as after a restore.
    for (const m of [extra, head]) await env.VAULT.put(`manifests/${m.id}.json`, JSON.stringify(m));
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", head.id);
    });
    const fresh = await runGc(env);
    expect(fresh.skipped).toBeNull();
    expect(fresh.deletedManifests).toBe(0);
    expect(await lock.listHistory(10, { before: head.id })).toEqual({ entries: [], complete: true });
    const aged = await runGc(env, { now: Date.now() + 2 * DAY });
    expect(aged.deletedManifests).toBe(1);
    expect(await env.VAULT.head(`manifests/${extra.id}.json`)).toBeNull();
    expect(await env.VAULT.head(`blobs/${h}`)).toBeNull();
    expect(await env.VAULT.head(`manifests/${head.id}.json`)).not.toBeNull();
  });

  it("resumes proof of thinned extras left after a splice, before deletes, on a legacy flat cut", async () => {
    const root = makeManifest({ files: {} });
    const a = makeManifest({ parent: root.id, files: {} });
    const x = makeManifest({ id: ulid(2), parent: a.id, files: {} });
    const y = makeManifest({ id: ulid(1), parent: x.id, files: {} });
    const head = makeManifest({ parent: y.id, files: {} });
    for (const m of [root, a, x, y, head]) await publish(m, m.parent);
    await env.VAULT.delete(`manifests/${root.id}.json`);
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM meta WHERE key = 'gc_tail'");
      sql.exec("DELETE FROM manifest_ids");
      sql.exec("DELETE FROM manifest_index WHERE id = ?", root.id);
      sql.exec("INSERT INTO manifest_splices (survivor_id, splice_parent, spliced) VALUES (?, ?, 2)", head.id, a.id);
    });
    const opts = { now: Date.now() + 2 * DAY, indexChunk: 1 };
    expect((await runGc(env, opts)).skipped).toBe("index_backfilling");
    expect((await lock.listHistory(10, { splices: true })).complete).toBe(false);
    for (const m of [x, y]) expect(await env.VAULT.head(`manifests/${m.id}.json`)).not.toBeNull();
    let report = await runGc(env, opts);
    for (let i = 0; i < 3 && report.skipped === "index_backfilling"; i++) report = await runGc(env, opts);
    expect(report.deletedManifests).toBe(2);
    for (const m of [x, y]) expect(await env.VAULT.head(`manifests/${m.id}.json`)).toBeNull();
    const page = await lock.listHistory(10, { splices: true });
    expect(page.complete).toBe(true);
    expect(page.entries.map((entry) => entry.id)).toEqual([head.id, a.id]);
  });

  it("accepts an extra ending at the missing parent even after registry backfill", async () => {
    const a = makeManifest({ files: {} });
    const b = makeManifest({ parent: a.id, files: {} });
    await publish(a, null);
    await publish(b, a.id);
    const extra = makeManifest({ parent: a.id, files: {} });
    await env.VAULT.put(`manifests/${extra.id}.json`, JSON.stringify(extra));
    await env.VAULT.delete(`manifests/${a.id}.json`);
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'gc_tail'");
      state.storage.sql.exec("DELETE FROM manifest_index WHERE id = ?", a.id);
    });
    expect((await runGc(env, { now: Date.now() + 2 * DAY })).deletedManifests).toBe(1);
    expect(await env.VAULT.head(`manifests/${extra.id}.json`)).toBeNull();
    expect(await env.VAULT.head(`manifests/${b.id}.json`)).not.toBeNull();
  });

  it("refuses a cycle among extras and names an unproven manifest", async () => {
    const head = makeManifest({ parent: ulid(), files: {} });
    const x = makeManifest({ parent: ulid(), files: {} });
    const y = makeManifest({ id: x.parent!, parent: x.id, files: {} });
    for (const m of [head, x, y]) await env.VAULT.put(`manifests/${m.id}.json`, JSON.stringify(m));
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", head.id);
    });
    await expect(runGc(env, { now: Date.now() + 2 * DAY })).rejects.toThrow(new RegExp(`${x.id}|${y.id}`));
    for (const m of [x, y]) expect(await env.VAULT.head(`manifests/${m.id}.json`)).not.toBeNull();
    expect((await lock.listHistory(10)).complete).toBe(false);
  });

  it("reserves legacy IDs before a sweep preceding the first commit, even off-chain", async () => {
    const orphan = makeManifest({ files: {} });
    const head = makeManifest({ files: {} });
    for (const m of [orphan, head]) await env.VAULT.put(`manifests/${m.id}.json`, JSON.stringify(m));
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", head.id);
    });
    expect((await runGc(env, { now: Date.now() + 2 * DAY })).deletedManifests).toBe(1);
    expect(await env.VAULT.head(`manifests/${orphan.id}.json`)).toBeNull();
    const reuse = await commit(token, { ...orphan, parent: head.id }, head.id);
    expect(reuse.status).toBe(409);
    expect(await reuse.json()).toMatchObject({ error: { code: "duplicate_manifest_id" } });
  });

  it.each(["head", "delta"])("refuses a missing %s reference even with all ETags intact", async (loss) => {
    const h = await seedBlob("must survive SQL damage");
    const a = makeManifest({ files: { note: { h } } });
    const b = makeManifest({ parent: a.id, files: loss === "head" ? a.files : {} });
    await publish(a, null);
    await publish(b, a.id);
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance, state) => {
      if (loss === "head") state.storage.sql.exec("DELETE FROM current_blob_refs");
      else state.storage.sql.exec("DELETE FROM manifest_blob_deltas WHERE manifest_id = ?", b.id);
    });
    await expect(runGc(env, { now: Date.now() + 2 * DAY })).rejects.toThrow(/blob reference index/);
    expect(await env.VAULT.head(`blobs/${h}`)).not.toBeNull();
  });

  it("checks an existing index in bounded chunks without dropping history or restarting after a commit", async () => {
    const h = await seedBlob("pre-upgrade");
    const a = makeManifest({ files: { note: { h } } });
    const b = makeManifest({ parent: a.id, files: {} });
    await publish(a, null);
    await publish(b, a.id);
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance, state) => {
      // A rolled-back Worker still inserts just these two columns.
      state.storage.sql.exec("DELETE FROM manifest_ids");
      state.storage.sql.exec("INSERT INTO manifest_ids (id, first_seen) SELECT id, created_at FROM manifest_index");
    });
    const opts = { now: Date.now() + 2 * DAY, indexChunk: 1 };
    expect((await runGc(env, opts)).skipped).toBe("index_backfilling");
    expect((await lock.listHistory(10)).entries.map((e) => e.id)).toEqual([b.id, a.id]);
    await publish(makeManifest({ parent: b.id, files: {} }), b.id);
    expect((await runGc(env, opts)).skipped).toBeNull();
    expect(await env.VAULT.head(`blobs/${h}`)).not.toBeNull();
  });

  it("cannot accept a rewritten manifest as the new truth on index reset", async () => {
    const h = await seedBlob("kept through a reset");
    const a = makeManifest({ files: { note: { h } } });
    await publish(a, null);
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'gc_index_backfilled'");
    });
    await env.VAULT.put(`manifests/${a.id}.json`, JSON.stringify({ ...a, files: {} }));
    await expect(runGc(env, { now: Date.now() + 2 * DAY })).rejects.toThrow(/changed since registration/);
    expect(await env.VAULT.head(`blobs/${h}`)).not.toBeNull();
  });

  it("does not report a successful collection when a live blob is missing", async () => {
    const h = await seedBlob("lost");
    await publish(makeManifest({ files: { note: { h } } }), null);
    const orphan = await seedBlob("should survive");
    await env.VAULT.delete(`blobs/${h}`);
    await expect(runGc(env, { now: Date.now() + 2 * DAY })).rejects.toThrow(/retained blob .* missing/);
    expect(await env.VAULT.head(`blobs/${orphan}`)).not.toBeNull();
  });

  /**
   * The migration cannot assume any one invocation can finish it: a request gets 10 ms of CPU
   * on the free plan, and a chain is one R2 GET and one JSON parse per link. Driven one link
   * at a time it must reach exactly the index a single pass would have built.
   */
  it("builds the same reference index one bounded step at a time", async () => {
    const now = Date.now() + 10 * DAY;
    const kept = await seedBlob("kept across the chain");
    const dropped = await seedBlob("dropped partway");
    const legacy1 = manifest(ulid(Date.now() - 3 * DAY), null, Date.now() - 3 * DAY, {
      "a.md": kept,
      "b.md": dropped,
    });
    const legacy2 = manifest(ulid(Date.now() - 2 * DAY), legacy1.id, Date.now() - 2 * DAY, {
      "a.md": kept,
    });
    const legacy3 = manifest(ulid(Date.now() - DAY), legacy2.id, Date.now() - DAY, { "a.md": kept });
    for (const m of [legacy1, legacy2, legacy3]) {
      await env.VAULT.put(`manifests/${m.id}.json`, JSON.stringify(m));
    }
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance: VaultLock, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", legacy3.id);
    });

    const first = await lock.advanceGcIndex({ maxManifests: 1 });
    expect(first).toMatchObject({ done: false, indexed: 1, cursor: legacy2.id });
    // Nothing may be deleted while the walk is only partly done.
    const midway = await runGc(env, { now, minAgeMs: 0, keepCount: 1, keepDays: 0, indexChunk: 1 });
    expect(midway.skipped).toBe("index_backfilling");
    expect(midway.deletedManifests).toBe(0);
    expect(await env.VAULT.head(`blobs/${dropped}`)).not.toBeNull();

    let guard = 0;
    let progress = await lock.advanceGcIndex({ maxManifests: 1 });
    while (!progress.done) {
      if (++guard > 10) throw new Error("index walk did not converge");
      progress = await lock.advanceGcIndex({ maxManifests: 1 });
    }
    // A finished index answers immediately and reads nothing further.
    expect(await lock.advanceGcIndex({ maxManifests: 1 })).toEqual({
      done: true,
      indexed: 0,
      cursor: null,
    });

    await runInDurableObject(lock, (_instance: VaultLock, state) => {
      expect(
        state.storage.sql
          .exec<{ id: string }>("SELECT id FROM manifest_index ORDER BY uploaded_at, id")
          .toArray()
          .map((r) => r.id)
      ).toEqual([legacy1.id, legacy2.id, legacy3.id]);
      expect(
        state.storage.sql.exec<{ hash: string }>("SELECT hash FROM current_blob_refs").toArray()
      ).toEqual([{ hash: kept }]);
      // legacy2 is where `dropped` stopped being referenced; legacy1 is where both began.
      expect(
        state.storage.sql
          .exec<{ manifest_id: string; hash: string; delta: number }>(
            "SELECT manifest_id, hash, delta FROM manifest_blob_deltas WHERE hash = ? ORDER BY delta",
            dropped
          )
          .toArray()
      ).toEqual([
        { manifest_id: legacy2.id, hash: dropped, delta: -1 },
        { manifest_id: legacy1.id, hash: dropped, delta: 1 },
      ]);
    });

    await setUploads([legacy1.id, legacy2.id, legacy3.id]);
    const report = await runGc(env, { now, minAgeMs: 0, keepCount: 1, keepDays: 0 });
    expect(report.skipped).toBeNull();
    expect(report.retainedManifests).toBe(1);
    expect(report.deletedManifests).toBe(2);
    expect(await env.VAULT.head(`blobs/${kept}`)).not.toBeNull();
    expect(await env.VAULT.head(`blobs/${dropped}`)).toBeNull();
  });

  /**
   * Cloudflare cannot fire a deployed Worker's Cron Trigger — `--test-scheduled` is a local
   * dev server only — so without these routes the only way to see GC act on a real vault is
   * to wait for 04:00 and read logs afterwards.
   */
  describe("admin trigger", () => {
    it("runs the sweep on demand and reports what it did", async () => {
      const blob = await seedBlob("swept by hand");
      const orphan = await seedBlob("nothing references me");
      await publish(makeManifest({ files: { "a.md": { h: blob } } }), null);

      const res = await SELF.fetch(`${BASE}/api/gc`, authed(ADMIN, { method: "POST" }));

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ skipped: null, retainedManifests: 1 });
      // minAgeMs defaults to a day, so a freshly written orphan is deliberately spared.
      expect(await env.VAULT.head(`blobs/${orphan}`)).not.toBeNull();
      expect(await env.VAULT.head(`blobs/${blob}`)).not.toBeNull();
    });

    it("advances the reference-index migration by the requested bound", async () => {
      const blob = await seedBlob("legacy");
      const legacy1 = manifest(ulid(Date.now() - 2 * DAY), null, Date.now() - 2 * DAY, {
        "a.md": blob,
      });
      const legacy2 = manifest(ulid(Date.now() - DAY), legacy1.id, Date.now() - DAY, {
        "a.md": blob,
      });
      await env.VAULT.put(`manifests/${legacy1.id}.json`, JSON.stringify(legacy1));
      await env.VAULT.put(`manifests/${legacy2.id}.json`, JSON.stringify(legacy2));
      await runInDurableObject(
        env.VAULT_LOCK.getByName("default"),
        (_instance: VaultLock, state) => {
          state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", legacy2.id);
        }
      );

      const step = await SELF.fetch(
        `${BASE}/api/gc/index?manifests=1`,
        authed(ADMIN, { method: "POST" })
      );
      expect(step.status).toBe(200);
      // One link per call, and the cursor names where the next one picks up.
      expect(await step.json()).toEqual({ done: false, indexed: 1, cursor: legacy1.id });

      const finish = await SELF.fetch(
        `${BASE}/api/gc/index?manifests=1`,
        authed(ADMIN, { method: "POST" })
      );
      expect(await finish.json()).toEqual({ done: true, indexed: 1, cursor: null });

      const again = await SELF.fetch(`${BASE}/api/gc/index`, authed(ADMIN, { method: "POST" }));
      expect(await again.json()).toEqual({ done: true, indexed: 0, cursor: null });
    });

    it("refuses an unusable bound rather than silently choosing one", async () => {
      for (const bad of ["0", "-3", "2.5", "1001", "lots"]) {
        const res = await SELF.fetch(
          `${BASE}/api/gc/index?manifests=${bad}`,
          authed(ADMIN, { method: "POST" })
        );
        expect(res.status).toBe(422);
      }
    });

    it("is admin-only — an access token may sync, not collect", async () => {
      const { token } = await mintToken("device");
      for (const path of ["/api/gc", "/api/gc/index"]) {
        expect((await SELF.fetch(`${BASE}${path}`, authed(token, { method: "POST" }))).status).toBe(
          403
        );
        expect((await SELF.fetch(`${BASE}${path}`, { method: "POST" })).status).toBe(401);
      }
    });
  });

  it("derives retained liveness without downloading retained manifests", async () => {
    const blob = await seedBlob("indexed");
    const first = makeManifest({ files: { "a.md": { h: blob } } });
    await publish(first, null);
    let manifestGets = 0;
    let listCalls = 0;
    const real = env.VAULT;
    const counting = {
      head: (key: string) => real.head(key),
      get: (key: string, options?: R2GetOptions) => {
        if (key.startsWith("manifests/")) manifestGets++;
        return real.get(key, options);
      },
      list: (options?: R2ListOptions) => {
        listCalls++;
        return real.list(options);
      },
      put: (key: string, value: ReadableStream | ArrayBuffer | string, options?: R2PutOptions) =>
        real.put(key, value, options),
      delete: (keys: string | string[]) => real.delete(keys),
    };

    const report = await runGc(
      { ...env, VAULT: counting as unknown as R2Bucket },
      { now: Date.now(), minAgeMs: 0 }
    );
    expect(report.skipped).toBeNull();
    expect(manifestGets).toBe(0);
    expect(listCalls).toBe(2); // one incremental pass per prefix at this bucket size
  });
});

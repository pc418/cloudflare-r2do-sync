import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { runGc } from "../src/gc";
import { BASE, authed, commit, makeManifest, mintToken, putBlob, setUploads, ulid } from "./helpers";
import type { Manifest } from "../src/manifest";

const DAY = 24 * 60 * 60 * 1000;

let token: string;

beforeEach(async () => {
  ({ token } = await mintToken("id-reuse-tester"));
});

async function head(): Promise<string | null> {
  const res = await SELF.fetch(`${BASE}/api/head`, authed(token));
  return ((await res.json()) as { head: string | null }).head;
}

async function commitOk(m: Manifest, expectedHead: string | null, opts: { reroot?: boolean } = {}) {
  const res = await commit(token, m, expectedHead, opts);
  if (res.status !== 200) throw new Error(`commit failed: ${res.status} ${await res.text()}`);
  return m.id;
}

async function storedManifest(id: string): Promise<Manifest | null> {
  const obj = await env.VAULT.get(`manifests/${id}.json`);
  return obj === null ? null : await obj.json();
}

/**
 * Manifest IDs are chosen by the client. Nothing else in the protocol stops a valid writer
 * from choosing one that already exists, and an overwritten ancestor closes the chain into a
 * cycle: `old → previous-head → … → old`. GC walks that until the Worker kills the request,
 * so the vault stops being collected at all. The ID registry is what makes it impossible.
 */
describe("manifest id reuse", () => {
  it("refuses to overwrite an ancestor, leaving head and the stored ancestor untouched", async () => {
    const h1 = await putBlob(token, "one");
    const m1 = makeManifest({ files: { "a.md": { h: h1 } } });
    await commitOk(m1, null);

    const h2 = await putBlob(token, "two");
    const m2 = makeManifest({ id: ulid(Date.now() + 1), parent: m1.id, files: { "b.md": { h: h2 } } });
    await commitOk(m2, m1.id);

    // The attack: a well-formed child of the current head that reuses the root's ID.
    const cycle = makeManifest({ id: m1.id, parent: m2.id, files: { "b.md": { h: h2 } } });
    const res = await commit(token, cycle, m2.id);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "duplicate_manifest_id" } });
    expect(await head()).toBe(m2.id);
    expect((await storedManifest(m1.id))?.parent).toBeNull();
  });

  it("refuses an id whose manifest GC has already deleted", async () => {
    // The registry has to outlive the object, or the ID becomes free again the moment
    // history is trimmed — and retained manifests still name it as their parent.
    const old = new Date(Date.now() - 90 * DAY).toISOString();
    const h1 = await putBlob(token, "ancient");
    const m1 = makeManifest({ files: { "a.md": { h: h1 } }, createdAt: old });
    await commitOk(m1, null);
    const m2 = makeManifest({ id: ulid(Date.now() + 1), parent: m1.id, files: { "a.md": { h: h1 } }, createdAt: old });
    await commitOk(m2, m1.id);

    await setUploads([m1.id, m2.id]);
    // Ages are measured from the upload time R2 recorded, so the logical clock moves past
    // keepDays rather than the manifests claiming to be old.
    const report = await runGc(env, { now: Date.now() + 100 * DAY, keepCount: 1, keepDays: 30, minAgeMs: 0 });
    expect(report.deletedManifests).toBe(1);
    expect(await storedManifest(m1.id)).toBeNull();

    const revived = makeManifest({ id: m1.id, parent: m2.id, files: { "a.md": { h: h1 } } });
    const res = await commit(token, revived, m2.id);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "duplicate_manifest_id" } });
  });

  it("refuses ids that predate the registry, backfilled from the bucket", async () => {
    // A vault deployed before this rule has manifests in R2 and no registry rows. The
    // backfill is what stops the upgrade from handing every historical ID back out.
    const legacyId = ulid(Date.now() - 5000);
    const legacy = makeManifest({ id: legacyId, files: {} });
    await env.VAULT.put(`manifests/${legacyId}.json`, JSON.stringify(legacy));

    const res = await commit(token, makeManifest({ id: legacyId, files: {} }), null);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "duplicate_manifest_id" } });
  });

  it("still treats an identical re-commit of the head as the idempotent retry it is", async () => {
    // The mirror write is the last step of a commit and can fail on its own. The client's
    // retry must repair it rather than be rejected as a duplicate.
    const h = await putBlob(token, "retry me");
    const m = makeManifest({ files: { "a.md": { h } } });
    await commitOk(m, null);
    await env.VAULT.delete("head.json");

    const res = await commit(token, m, null);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ head: m.id });
    const mirror = await env.VAULT.get("head.json");
    expect(await mirror!.json()).toEqual({ head: m.id });
  });

  it("accepts a retry whose JSON key order differs", async () => {
    const h = await putBlob(token, "reordered");
    const m = makeManifest({ files: { "a.md": { h } } });
    await commitOk(m, null);

    const reordered = {
      files: m.files,
      createdAt: m.createdAt,
      device: m.device,
      parent: m.parent,
      id: m.id,
      v: m.v,
    } as unknown as Manifest;
    const res = await commit(token, reordered, null);
    expect(res.status).toBe(200);
  });

  it("refuses a re-commit of the head id that carries different content", async () => {
    const h1 = await putBlob(token, "original");
    const m = makeManifest({ files: { "a.md": { h: h1 } } });
    await commitOk(m, null);

    const h2 = await putBlob(token, "substituted");
    const impostor = { ...m, files: { "a.md": { h: h2, size: 1, mtime: 1_754_000_000_000 } } };
    const res = await commit(token, impostor as Manifest, null);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "duplicate_manifest_id" } });
    // The published snapshot still says what it said when it was published.
    expect((await storedManifest(m.id)) as unknown as { files: Record<string, { h: string }> }).toMatchObject({
      files: { "a.md": { h: h1 } },
    });
  });

  it("refuses a reroot that reuses an orphaned id", async () => {
    const h = await putBlob(token, "content");
    const m1 = makeManifest({ files: { "a.md": { h } } });
    await commitOk(m1, null);

    const res = await commit(token, makeManifest({ id: m1.id, files: { "a.md": { h } } }), m1.id, {
      reroot: true,
    });
    // Same id as the head but different content (parent differs from the stored one is not
    // even reached — content comparison rejects it first).
    expect(res.status).toBe(409);
    expect(await head()).toBe(m1.id);
  });
});

describe("gc chain walking", () => {
  it("does not derive a child delta or acknowledge a retry from a rewritten head", async () => {
    const h = await putBlob(token, "not inherited");
    const parent = makeManifest({ files: {} });
    await commitOk(parent, null);
    const rewritten = makeManifest({ id: parent.id, files: { note: { h } } });
    await env.VAULT.put(`manifests/${parent.id}.json`, JSON.stringify(rewritten));
    const child = makeManifest({ parent: parent.id, files: rewritten.files });
    expect((await commit(token, child, parent.id)).status).toBe(500);
    expect((await commit(token, rewritten, null)).status).toBe(500);
    expect(await head()).toBe(parent.id);
    expect(await storedManifest(child.id)).toBeNull();
  });

  it("rejects a rewritten head while an index reset is pending", async () => {
    const parent = makeManifest({ files: {} });
    await commitOk(parent, null);
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM manifest_index");
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'gc_index_backfilled'");
    });
    await env.VAULT.put(`manifests/${parent.id}.json`, JSON.stringify({ ...parent, device: "changed" }));
    const child = makeManifest({ parent: parent.id, files: {} });
    expect((await commit(token, child, parent.id)).status).toBe(500);
    expect(await head()).toBe(parent.id);
  });

  it("reserves an ID still named by a legacy cut before the first sweep", async () => {
    const a = makeManifest({ files: {} });
    const b = makeManifest({ parent: a.id, files: {} });
    await commitOk(a, null);
    await commitOk(b, a.id);
    await env.VAULT.delete(`manifests/${a.id}.json`);
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM manifest_index WHERE id = ?", a.id);
      state.storage.sql.exec("DELETE FROM manifest_ids WHERE id = ?", a.id);
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'gc_tail'");
    });
    expect((await commit(token, { ...a, parent: b.id }, b.id)).status).toBe(409);
    expect(await head()).toBe(b.id);
  });

  it("checks a pre-index parent's identity even without an ETag", async () => {
    const id = ulid();
    await env.VAULT.put(`manifests/${id}.json`, JSON.stringify(makeManifest({ files: {} })));
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", id);
    });
    expect((await commit(token, makeManifest({ parent: id, files: {} }), id)).status).toBe(500);
    expect(await head()).toBe(id);
  });

  it("fails closed when a retained manifest is rewritten in R2 behind the index", async () => {
    const h = await putBlob(token, "cycle content");
    const m1 = makeManifest({ files: { "a.md": { h } } });
    await commitOk(m1, null);
    const m2 = makeManifest({ id: ulid(Date.now() + 1), parent: m1.id, files: { "a.md": { h } } });
    await commitOk(m2, m1.id);

    // Corruption that predates the registry: the root now points back at its own child. GC
    // plans from the Durable Object's index rather than from R2, so what catches this is the
    // stored ETag no longer matching — which catches every out-of-band rewrite, not just the
    // ones that happen to close a cycle.
    await env.VAULT.put(`manifests/${m1.id}.json`, JSON.stringify({ ...m1, parent: m2.id }));

    await expect(runGc(env, { now: Date.now(), keepCount: 50, minAgeMs: 0 })).rejects.toThrow(
      /changed in R2 after it was indexed/
    );
    // Fail-closed means nothing was deleted on the way to noticing.
    expect(await env.VAULT.head(`blobs/${h}`)).not.toBeNull();
  });

  it("fails closed on a cyclic pre-index chain instead of walking until the CPU limit", async () => {
    const h = await putBlob(token, "legacy cycle content");
    const m1 = makeManifest({ files: { "a.md": { h } } });
    const m2 = makeManifest({ id: ulid(Date.now() + 1), parent: m1.id, files: { "a.md": { h } } });
    // A vault from before reference indexing: history in R2, an authoritative head, and no
    // index. The backfill is the only walk that reads R2's parent pointers, so it is the one
    // that has to notice the cycle.
    await env.VAULT.put(`manifests/${m1.id}.json`, JSON.stringify({ ...m1, parent: m2.id }));
    await env.VAULT.put(`manifests/${m2.id}.json`, JSON.stringify(m2));
    await runInDurableObject(env.VAULT_LOCK.getByName("default"), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", m2.id);
    });

    await expect(runGc(env, { now: Date.now(), keepCount: 50, minAgeMs: 0 })).rejects.toThrow(
      /manifest chain cycles at/
    );
    expect(await env.VAULT.head(`blobs/${h}`)).not.toBeNull();
  });

  it("still catches a cycle when the walk crosses an invocation boundary", async () => {
    const h = await putBlob(token, "resumed cycle content");
    const m1 = makeManifest({ files: { "a.md": { h } } });
    const m2 = makeManifest({ id: ulid(Date.now() + 1), parent: m1.id, files: { "a.md": { h } } });
    const m3 = makeManifest({ id: ulid(Date.now() + 2), parent: m2.id, files: { "a.md": { h } } });
    // m1 points back at m3, so the loop only closes on the walk's third link — past the bound
    // of a single call. An in-memory visited set would not survive to see it.
    await env.VAULT.put(`manifests/${m1.id}.json`, JSON.stringify({ ...m1, parent: m3.id }));
    await env.VAULT.put(`manifests/${m2.id}.json`, JSON.stringify(m2));
    await env.VAULT.put(`manifests/${m3.id}.json`, JSON.stringify(m3));
    const lock = env.VAULT_LOCK.getByName("default");
    await runInDurableObject(lock, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('head', ?)", m3.id);
    });

    // Two calls of real progress, then the loop closes on a link neither of them could have
    // held in memory.
    expect(await lock.advanceGcIndex({ maxManifests: 1 })).toMatchObject({
      done: false,
      cursor: m2.id,
    });
    expect(await lock.advanceGcIndex({ maxManifests: 1 })).toMatchObject({
      done: false,
      cursor: m1.id,
    });
    // Awaited inside a plain async wrapper: a Durable Object RPC promise is a pipelining
    // proxy, so handing it straight to `.rejects` makes the matcher's own property access an
    // RPC call and the assertion fails on that instead of on the rejection.
    const advance = async (): Promise<void> => {
      await lock.advanceGcIndex({ maxManifests: 1 });
    };
    await expect(advance()).rejects.toThrow(/manifest chain cycles at/);
    expect(await env.VAULT.head(`blobs/${h}`)).not.toBeNull();
  });
});

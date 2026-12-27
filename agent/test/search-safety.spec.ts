import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SyncApi } from "../../plugin/src/api";
import type { AgentState } from "../src/agent-state";
import { SearchIndex } from "../src/index-store";
import { MAX_FILE_BYTES } from "../src/search";
import { callTool } from "../src/tools";
import { VaultView } from "../src/vault";
import { VaultWriter } from "../src/write";
import { fakeVault, seed, testCrypto } from "./helpers";

async function fixture(sql: SqlStorage, text = "ÉCOLE") {
  const index = new SearchIndex(sql);
  const vault = fakeVault();
  const crypto = await testCrypto();
  await seed(vault, crypto, { "note.md": text });
  const api = new SyncApi({ baseUrl: "https://vault.test", token: "t", http: vault.http });
  const view = new VaultView({ api, writeApi: api, crypto });
  const writer = new VaultWriter({ view, device: "agent" });
  const search = (query = "école", max_results = 20, scope: { folder?: string; glob?: string } = {}) =>
    callTool("search", { query, max_results, ...scope }, { view, index, writable: true, enqueue: (op) => writer.seal([op])[0] });
  return { index, vault, view, writer, search, crypto };
}

const run = (body: (sql: SqlStorage, state: AgentState) => Promise<void>) =>
  runInDurableObject(env.AGENT.getByName(crypto.randomUUID()), (instance: AgentState, state) =>
    body(state.storage.sql, instance)
  );

describe("search coverage", () => {
  it("keeps non-ASCII substring hits after warming, without fetching blobs", () => run(async (sql) => {
    const { search, vault } = await fixture(sql, "ÉCOLE\n\0ÉCOLE");
    expect(await search()).toContain("2 match(es)");
    vault.requests.length = 0;
    const warm = await search();
    expect(warm).toContain("2 match(es)");
    expect(warm).toContain("all 1 searched");
    expect(vault.requests.some((r) => r.includes("/api/blobs/"))).toBe(false);
  }));

  it("rejects an empty query even after warming", () => run(async (sql) => {
    const { search } = await fixture(sql);
    await search();
    await expect(search("")).rejects.toThrow(/non-empty/);
  }));

  it("clamps limits and reports additional lines even in the last note", () => run(async (sql) => {
    const { search } = await fixture(sql, "match\n".repeat(101));
    expect(await search("match", 1)).toContain("budget hit");
    const warm = await search("match", 0);
    expect(warm).toMatch(/^1 match/);
    expect(warm).toContain("more matches");
    expect(await search("match", 500)).toMatch(/^100 match/);
  }));

  it("never counts oversized text as searched", () => run(async (sql) => {
    const { search } = await fixture(sql, "x".repeat(MAX_FILE_BYTES + 1));
    for (let i = 0; i < 2; i++) expect(await search()).toContain("0/1 searched, budget hit");
  }));

  it("counts only the scoped notes reached before the index stops at an extra hit", () => run(async (sql) => {
    const { vault, crypto, search } = await fixture(sql);
    await seed(vault, crypto, {
      "a.md": "outside",
      "in/a.md": "no hit",
      "in/b.md": "match\nmatch",
      "in/c.md": "match",
    });
    await search();
    vault.requests.length = 0;
    const limited = await search("match", 1, { folder: "in" });
    expect(limited).toContain("in/b.md:1");
    expect(limited).toContain("2/3 searched");
    expect(limited).toContain("more matches");
    expect(await search("match", 3, { glob: "in/**" })).toContain("all 3 searched");
    expect(vault.requests.some((r) => r.includes("/api/blobs/"))).toBe(false);
  }));

  it("does not count other folders as coverage for an oversized note", () => run(async (sql) => {
    const { vault, crypto, search } = await fixture(sql);
    await seed(vault, crypto, { "outside.md": "match", "in/big.md": "x".repeat(MAX_FILE_BYTES + 1) });
    for (let i = 0; i < 2; i++) {
      expect(await search("match", 1, { folder: "in" })).toContain("0/1 searched, budget hit");
    }
  }));

  it("reports a coverage gap through a transient outage and retries the same hash", () => run(async (sql, state) => {
    const { search, vault } = await fixture(sql);
    vault.before = async (url) => {
      if (url.startsWith("/api/blobs/")) throw new Error("offline");
    };
    expect(await search()).toContain("no answer, not no match");
    expect((await state.indexStatus()).pending).toBe(1);
    expect(await search()).not.toContain("all");
    vault.before = undefined;
    expect(await search()).toContain("note.md");
    expect(await search()).toContain("all 1 searched");
  }));

  for (const action of ["drop", "newer search"]) {
    it(`fences an older scan across a ${action}`, () => run(async (sql) => {
      const { index, vault, search, crypto } = await fixture(sql);
      let release!: () => void;
      let ready!: () => void;
      const reached = new Promise<void>((resolve) => { ready = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      vault.before = async (url) => {
        if (!url.startsWith("/api/blobs/")) return;
        vault.before = undefined;
        ready();
        await gate;
      };
      const old = search();
      await reached;
      if (action === "drop") index.drop();
      else {
        await seed(vault, crypto, { "other.md": "new" });
        await search();
      }
      release();
      await old;
      expect(index.status().head).toBe(action === "drop" ? null : vault.head);
      expect(sql.exec("SELECT path FROM notes WHERE path = 'note.md'").toArray()).toEqual([]);
    }));
  }
});

describe("optional search index", () => {
  it("does not block dispatch if initialization fails", () => run(async (sql, state) => {
    sql.exec("CREATE TABLE unrelated (v TEXT); CREATE INDEX notes ON unrelated(v)");
    await expect(state.call("unknown", {})).rejects.toThrow(/unknown tool/);
  }));

  it("falls back on query failure and keeps a scan result despite failed catch-up", () => run(async (sql) => {
    const { index, search } = await fixture(sql);
    await search();
    index.query = () => { throw new Error("failed query"); };
    index.catchUp = async () => { throw new Error("failed update"); };
    expect(await search()).toContain("note.md:1");
  }));

  it("returns the committed result even if policy cleanup fails", () => run(async (sql) => {
    const { index, view, writer } = await fixture(sql);
    index.retainPolicy = () => { throw new Error("failed cleanup"); };
    const result = await callTool("append", { path: "note.md", text: "once" }, {
      view, index, writable: true, enqueue: (op) => writer.seal([op])[0],
    });
    expect(result).toContain("appended");
    expect(new TextDecoder().decode(await view.read((await view.snapshot()).files["note.md"]))).toBe("ÉCOLE\nonce");
  }));
});

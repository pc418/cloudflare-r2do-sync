import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { teardown } from "./sandbox.mjs";

test("teardown consumes only credential files of successfully destroyed sandboxes", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "sandbox-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(path.join(dir, "archive"));
  const keep = ["notes-master-key.txt", ".env.sandbox.a.old"];
  for (const name of keep) writeFileSync(path.join(dir, name), "keep");
  const remaining = () => readdirSync(dir).sort();
  const initial = remaining();
  await teardown(dir, null, assert.fail);
  assert.deepEqual(remaining(), initial);
  for (const name of [".env.sandbox", ".env.sandbox.a"]) writeFileSync(path.join(dir, name), "sandbox");
  await assert.rejects(teardown(dir, null, async (suffix) => {
    if (suffix === "a") throw new Error("bucket failed");
    assert.equal(suffix, "");
  }), /bucket failed/);
  assert.deepEqual(remaining(), [...initial, ".env.sandbox.a"].sort());
  await teardown(dir, "a", async (suffix) => assert.equal(suffix, "a"));
  assert.deepEqual(remaining(), initial);
});

test("only a pinned non-production membership and exact record authorize teardown", async () => {
  const { sandboxRunner, checkSandbox } = await import("./sandbox.mjs");
  const id = "a".repeat(32), prod = "b".repeat(32);
  for (const forbidden of [id, undefined, ""]) assert.throws(() => sandboxRunner({ id }, forbidden));
  const run = sandboxRunner({ id }, prod, (_, opts) => opts.accountId);
  assert.equal(run(["delete"]), id);
  const record = { R2DO_SANDBOX_OWNER: `${id}:worker:storage` };
  checkSandbox(record, id, "worker", "storage");
  assert.throws(() => checkSandbox(record, prod, "worker", "storage"));
  assert.throws(() => checkSandbox(record, id, "other", "storage"));
  assert.throws(() => checkSandbox(record, id, "worker", "other"));
});

test("readiness checks the actual sandbox URL and fails closed", async () => {
  const { requireHealth } = await import("./sandbox.mjs");
  const url = "https://demo-sandbox.team.workers.dev";
  await requireHealth(url, ({ workerUrl }) => workerUrl === url);
  await assert.rejects(requireHealth(url, () => false), /no token minted/);
});

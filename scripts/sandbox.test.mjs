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

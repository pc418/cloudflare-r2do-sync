import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { teardown } from "./sandbox.mjs";
import { ROOT } from "./setup-lib.mjs";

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

// Use a disposable checkout: the CLI reads and writes its real ownership
// records, but every Wrangler invocation goes to a local stand-in.
function sandboxFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "sandbox-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["scripts", "worker/wrangler.jsonc", "worker/node_modules/jsonc-parser"]) {
    cpSync(path.join(ROOT, name), path.join(root, name), { recursive: true });
  }
  writeFileSync(path.join(root, ".env"), `CLOUDFLARE_ACCOUNT_ID=${"b".repeat(32)}\n`);
  const bin = path.join(root, "worker/node_modules/wrangler/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "wrangler.js"), `
    const fs = require("node:fs");
    const [cmd, sub, action, name] = process.argv.slice(2);
    const fail = (msg) => { console.error(msg); process.exit(1); };
    if (cmd === "whoami") console.log(JSON.stringify({loggedIn:true, accounts:[{id:"a".repeat(32)}]}));
    else if (cmd === "secret" && sub === "list") {
      if (!fs.existsSync("uploaded")) fail('Worker "' + name + '" not found.');
      console.log("[]");
    } else if (cmd === "r2" && sub === "bucket") {
      if (action === "create") {
        if (fs.existsSync("bucket")) fail("already exists [code: 10004]");
        fs.writeFileSync("bucket", name);
      } else if (action === "delete") fs.unlinkSync("bucket");
    } else if (cmd === "deploy") {
      if (process.env.STAGE === "build") {
        console.log("Uploaded unrelated (0.12 sec)");
        fail("build failed");
      }
      if (process.env.STAGE === "retry") fail("retry reached upload");
      const config = JSON.parse(fs.readFileSync(action));
      fs.writeFileSync("uploaded", config.name);
      console.log("Uploaded " + config.name + " (0.12 sec)");
      fail("trigger failed");
    } else fail("unexpected call: " + cmd);
  `);
  return {
    worker: (name) => path.join(root, "worker", name),
    run(stage, ...args) {
      const res = spawnSync(process.execPath, ["scripts/sandbox.mjs", ...args], {
        cwd: root, encoding: "utf8", timeout: 10000,
        env: { HOME: root, PATH: process.env.PATH, STAGE: stage },
      });
      assert.ifError(res.error);
      return res;
    },
  };
}

test("failed first build leaves a recoverable bucket but no authority over a Worker", (t) => {
  const { run, worker } = sandboxFixture(t);
  assert.match(run("build").stderr, /build failed/);
  assert.ok(existsSync(worker("bucket")));
  assert.match(run("retry").stderr, /retry reached upload/);
  writeFileSync(worker("uploaded"), "unrelated");
  assert.match(run("retry").stderr, /already exists/);
  assert.notEqual(run("retry", "--destroy", "--all").status, 0);
  assert.ok(existsSync(worker("bucket")));
  rmSync(worker("uploaded"));
  const removed = run("retry", "--destroy", "--all");
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(existsSync(worker("bucket")), false);
});

test("confirmed sandbox upload followed by trigger failure can be retried", (t) => {
  const { run, worker } = sandboxFixture(t);
  assert.match(run("trigger").stderr, /trigger failed/);
  assert.ok(existsSync(worker("uploaded")));
  assert.match(run("retry").stderr, /retry reached upload/);
});

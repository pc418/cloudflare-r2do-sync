import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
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
    const stage = fs.readFileSync("stage", "utf8");
    fs.appendFileSync("calls", JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
    const fail = (msg) => { console.error(msg); process.exit(1); };
    if (cmd === "whoami") console.log(JSON.stringify({loggedIn:true, accounts:[{id:"a".repeat(32)}]}));
    else if (cmd === "secret" && sub === "list") {
      if (!fs.existsSync("uploaded") || name.startsWith("sandbox-purge-")) fail('Worker "' + name + '" not found.');
      console.log("[]");
    } else if (cmd === "r2" && sub === "bucket") {
      if (action === "create") {
        if (fs.existsSync("bucket")) fail("already exists [code: 10004]");
        fs.writeFileSync("bucket", name);
      } else if (action === "delete") fs.unlinkSync("bucket");
    } else if (cmd === "deploy") {
      if (stage === "build") {
        console.log("Uploaded unrelated (0.12 sec)");
        fail("build failed");
      }
      if (stage === "retry") fail("retry reached upload");
      const config = JSON.parse(fs.readFileSync(action));
      fs.writeFileSync("uploaded", config.name);
      console.log("Uploaded " + config.name + " (0.12 sec)");
      fail("trigger failed");
    } else fail("unexpected call: " + cmd);
  `);
  return {
    root,
    calls: () => readFileSync(path.join(root, "worker/calls"), "utf8").trim().split("\n").map(JSON.parse),
    worker: (name) => path.join(root, "worker", name),
    run(stage, ...args) {
      writeFileSync(path.join(root, "worker/stage"), stage);
      const res = spawnSync(process.execPath, ["scripts/sandbox.mjs", ...args], {
        cwd: root, encoding: "utf8", timeout: 10000,
        env: {
          HOME: root, PATH: process.env.PATH, HTTPS_PROXY: "http://proxy.example:8888", no_proxy: "localhost",
          CLOUDFLARE_ACCOUNT_ID: "e".repeat(32), CF_ACCOUNT_ID: "c".repeat(32),
          WRANGLER_CI_OVERRIDE_NAME: "unrelated", CLOUDFLARE_ENV: "staging", WRANGLER_LOG_SANITIZE: "false",
          CLOUDFLARE_API_BASE_URL: "https://other.example", WRANGLER_WRITE_LOGS: "true",
          WRANGLER_LOG_PATH: "public.log", CLOUDFLARE_API_TOKEN: "ambient", NODE_OPTIONS: "--no-warnings",
        },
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

test("Wrangler children receive login and proxy settings but no ambient overrides", (t) => {
  const { root, run, calls } = sandboxFixture(t);
  assert.match(run("trigger").stderr, /trigger failed/);
  assert.match(run("retry", "--destroy").stderr, /retry reached upload/);
  const children = calls();
  assert.ok(children.some(({ args }) => args[0] === "whoami"));
  assert.ok(children.some(({ args }) => args[0] === "deploy" && args[2].includes("purge")));
  const purgeProbe = children.find(({ args }) => args[0] === "secret" && args[3].startsWith("sandbox-purge-"));
  assert.doesNotMatch(purgeProbe.args[3], /-sandbox/);
  for (const { args, env } of children) {
    assert.equal(env.HOME, root);
    assert.equal(env.HTTPS_PROXY, "http://proxy.example:8888");
    assert.equal(env.no_proxy, "localhost");
    const overrides = ["WRANGLER_CI_OVERRIDE_NAME", "CLOUDFLARE_API_BASE_URL", "CF_ACCOUNT_ID",
      "WRANGLER_LOG_PATH", "CLOUDFLARE_API_TOKEN", "NODE_OPTIONS"];
    assert.deepEqual(overrides.filter((key) => key in env), []);
    assert.equal(env.CLOUDFLARE_ACCOUNT_ID, args[0] === "whoami" ? undefined : "a".repeat(32));
    assert.ok(!env.CLOUDFLARE_ENV);
    assert.equal(env.WRANGLER_LOG_SANITIZE, "true");
    assert.equal(env.WRANGLER_WRITE_LOGS, "false");
    assert.equal(args[args.indexOf("--env-file") + 1], devNull);
  }
});

test("benchmark Worker and purge names are reserved even during bulk teardown", (t) => {
  for (const suffix of ["naive", "naive-purge"]) {
    const { root, run, worker } = sandboxFixture(t);
    const deployed = run("build", "--suffix", suffix);
    assert.equal(deployed.status, 1);
    assert.match(deployed.stderr, /reserved.*benchmark/);
    const dir = path.join(root, "testvault");
    mkdirSync(dir, { recursive: true });
    const record = path.join(dir, ".env.sandbox." + suffix);
    writeFileSync(record, "unrelated");
    for (const selection of [["--suffix", suffix], ["--all"]]) {
      assert.match(run("retry", "--destroy", ...selection).stderr, /reserved.*benchmark/);
      assert.ok(existsSync(record));
    }
    assert.equal(existsSync(worker("calls")), false);
  }
});

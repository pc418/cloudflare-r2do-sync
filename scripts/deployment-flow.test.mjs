import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { deriveBits, keyIdOf, manifestAad } from "./restore.mjs";
import { loadWorkerDeployConfig } from "./worker-config.mjs";
import { ROOT, loadEnvFile, readHandoffSections } from "./setup-lib.mjs";

// Run the actual CLIs in a disposable checkout. No account, credentials or
// build: stub just the bundler and HTTP; observe the lock at every publication.
async function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "deploy-flow-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (name) => path.join(root, name);
  for (const name of ["scripts", "worker/wrangler.jsonc", "worker/node_modules/jsonc-parser"]) {
    cpSync(path.join(ROOT, name), file(name), { recursive: true });
  }
  for (const pkg of ["worker", "agent"]) {
    const dir = file(`${pkg}/node_modules/esbuild/lib`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "main.js"), 'exports.build = async () => ({outputFiles:[{text:"bundle"}]});');
  }
  mkdirSync(file("worker/dist"));
  writeFileSync(file("worker/dist/worker.js"), "bundle");
  const master = Buffer.alloc(32, 1);
  const manifest = { v: 3, id: "0".repeat(26), parent: null, device: "test", createdAt: "now", blobs: [], keyId: await keyIdOf(master) };
  const iv = Buffer.alloc(12);
  const cipher = createCipheriv("aes-256-gcm", await deriveBits(master, "manifest", 32), iv);
  cipher.setAAD(Buffer.from(manifestAad(manifest)));
  const data = Buffer.concat([cipher.update("{}"), cipher.final(), cipher.getAuthTag()]);
  manifest.enc = { alg: "AES-GCM", iv: iv.toString("base64"), data: data.toString("base64") };
  writeFileSync(file("snapshot.json"), JSON.stringify(manifest));
  writeFileSync(file(".env.notes"), `WORKER_URL=https://notes.team.workers.dev\nADMIN_TOKEN=private-admin\nVAULT_BUCKET_OWNED=${"a".repeat(32)}:notes\n`);
  writeFileSync(file(".env.agent.notes"), "AGENT_URL=https://notes-agent.team.workers.dev\nMCP_BEARER=private-bearer\nREAD_TOKEN_ID=old-r\nWRITE_TOKEN_ID=old-w\n");
  const run = (script, args, mode = "ok") => {
    const vaultArgs = mode === "default" ? [] : ["--vault", "notes"];
    const res = spawnSync(process.execPath, ["--import", "./scripts/test-support/cloud.mjs", `scripts/${script}.mjs`, ...vaultArgs, ...args], {
      cwd: root, encoding: "utf8", timeout: 10000,
      env: { HOME: root, PATH: process.env.PATH, MODE: mode, VAULT_MASTER_KEY: master.toString("base64"),
        ...(mode === "record-failure" ? { VAULT_CONFIG_DIR: ".custom" } : {}),
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_TOKEN: "stub" },
    });
    assert.equal(res.error, undefined);
    assert.doesNotMatch(res.stdout + res.stderr, /private-(admin|bearer|token)/);
    const lock = mode === "default" ? "DEPLOY-CREDENTIALS.txt.lock" : "DEPLOY-CREDENTIALS.notes.txt.lock";
    assert.equal(existsSync(file(lock)), false, res.stderr);
    return res;
  };
  return { file, run, agent: () => loadEnvFile(root, ".env.agent.notes") };
}

test("retry after failed recording preserves the installed config directory", async (t) => {
  const { run, file, agent } = await fixture(t);
  appendFileSync(file(".env.agent.notes"), "VAULT_CONFIG_DIR=.obsidian\n");
  const failed = run("deploy-agent", ["--writable"], "record-failure");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /failed to record credentials.*disk full/);
  assert.equal(readFileSync(file("uploaded-dir"), "utf8"), ".custom");
  assert.equal(agent().VAULT_CONFIG_DIR, ".obsidian");
  const retry = run("deploy-agent", ["--writable"]);
  assert.equal(readFileSync(file("uploaded-dir"), "utf8"), ".custom");
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(agent().VAULT_CONFIG_DIR, ".custom");
});

test("routing failure after upload keeps the installed pair; retry retires only its predecessors", async (t) => {
  const { run, agent, file } = await fixture(t);
  const failed = run("deploy-agent", ["--writable", "--rotate-tokens"], "route-failure");
  assert.match(failed.stderr, /enable-subdomain/);
  assert.equal(failed.status, 1);
  assert.equal(existsSync(file("revoked")), false);
  assert.equal(agent().READ_TOKEN_ID, "new-r");
  assert.equal(agent().WRITE_TOKEN_ID, "new-w");
  assert.equal(agent().PENDING_REVOKE_TOKEN_IDS, "old-r,old-w");
  assert.equal(agent().VAULT_CONFIG_DIR, ".custom");
  const retry = run("deploy-agent", ["--writable"], "retry");
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(readFileSync(file("revoked"), "utf8"), "old-r\nold-w\n");
  assert.equal(agent().PENDING_REVOKE_TOKEN_IDS, "");
  assert.equal(agent().MCP_BEARER, "private-bearer");
});

test("revoked ids require replacement even when the Worker lists both secrets", async (t) => {
  const { run, agent } = await fixture(t);
  const res = run("deploy-agent", ["--writable"], "revoked");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(agent().WRITE_TOKEN_ID, "new-w");
});

test("a rejected upload rolls back only the new pair", async (t) => {
  const { run, agent, file } = await fixture(t);
  const res = run("deploy-agent", ["--writable", "--rotate-tokens"], "reject");
  assert.match(res.stderr, /FAIL \[upload\]/);
  assert.equal(readFileSync(file("revoked"), "utf8"), "new-r\nnew-w\n");
  assert.equal(agent().READ_TOKEN_ID, "old-r");
});

test("setup and combined deploy hold the lock through publication and do not reissue working agent credentials", async (t) => {
  const { run, file, agent } = await fixture(t);
  const setup = run("setup", ["--token", "--yes", "--out", "token.json"]);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(JSON.parse(readFileSync(file("token.json"))).accessToken, "private-token");
  const deploy = run("deploy", ["--yes", "--agent", "--agent-writable"]);
  assert.equal(deploy.status, 0, deploy.stderr);
  assert.deepEqual(Object.keys(readHandoffSections(file("DEPLOY-CREDENTIALS.notes.txt"))), ["vault", "mcp"]);
  assert.equal(agent().READ_TOKEN_ID, "old-r");
  assert.equal(existsSync(file("revoked")), false);
});

test("an ambiguous PUT and a failed authenticated smoke test defer both retirements", async (t) => {
  for (const mode of ["uncertain", "auth-failure"]) {
    const { run, agent, file } = await fixture(t);
    const res = run("deploy-agent", ["--writable", "--rotate-tokens"], mode);
    assert.equal(res.status, 1);
    assert.match(res.stderr, mode === "uncertain" ? /upload uncertain/ : /agent vault read failed/);
    assert.equal(Boolean(agent().UNCERTAIN_UPLOAD), mode === "uncertain");
    assert.equal(agent().PENDING_REVOKE_TOKEN_IDS, "old-r,old-w");
    assert.equal(existsSync(file("revoked")), false);
  }
});

test("REST cannot reuse claimed storage for an absent or differently bound Worker", async (t) => {
  for (const mode of ["absent", "other-bucket"]) {
    const { file, run } = await fixture(t);
    if (mode === "absent") writeFileSync(file(".env.notes"), `VAULT_BUCKET_OWNED=${"a".repeat(32)}:notes\n`);
    const refused = run("deploy", ["--yes"], mode);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /--adopt-bucket/);
    assert.equal(existsSync(file("mutations")), false);
    const adopted = run("deploy", ["--yes", "--adopt-bucket"], mode);
    assert.equal(adopted.status, 0, adopted.stderr);
    assert.ok(existsSync(file("mutations")));
  }
});

test("default and named REST redeploys keep a bound legacy vault and pending credentials", async (t) => {
  for (const mode of ["default", "named"]) {
    const { file, run } = await fixture(t);
    const isDefault = mode === "default";
    const { scriptName, bucket } = isDefault ? loadWorkerDeployConfig() : { scriptName: "notes", bucket: "notes" };
    const env = isDefault ? ".env" : ".env.notes";
    const id = "a".repeat(32);
    writeFileSync(file(env), `WORKER_URL=https://${scriptName}.team.workers.dev\nADMIN_TOKEN=private-admin\nVAULT_BUCKET_OWNED=${id}:${bucket}\n`);
    writeFileSync(file(isDefault ? "DEPLOY-CREDENTIALS.txt" : "DEPLOY-CREDENTIALS.notes.txt"), "pending");
    const result = run("deploy", ["--yes"], mode);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(readFileSync(file("mutations"), "utf8"), /\/secrets|\/api\/tokens/);
    const saved = loadEnvFile(path.dirname(file(env)), env);
    assert.equal(saved.ADMIN_TOKEN, "private-admin");
    assert.equal(saved.VAULT_WORKER_OWNED, id + ":" + scriptName);
    assert.equal(saved.VAULT_BUCKET_OWNED, id + ":" + bucket);
  }
});

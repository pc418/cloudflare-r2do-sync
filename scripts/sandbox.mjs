#!/usr/bin/env node
// Stands up (and tears down) THROWAWAY Workers for the live UI test suite.
//
// This is the one place in the repo that runs `wrangler`, and it is deliberately not
// scripts/deploy.mjs. The two paths must never converge: deploy.mjs is the production path and
// authenticates with the REST token in ../.env; this one authenticates with whatever account
// the local wrangler happens to be logged into, which is a different account entirely. The
// account guard below is what keeps that distinction honest — it refuses to run if the
// wrangler login turns out to BE the production account.
//
//   node scripts/sandbox.mjs                     # the default sandbox
//   node scripts/sandbox.mjs --suffix encryption # an isolated one for one test group
//   node scripts/sandbox.mjs --destroy --all     # purge storage, delete every sandbox
//
// One deployment serves one vault: the Durable Object is `getByName("default")` and there is
// exactly one head. Test groups that reroot, force-push or re-key would therefore invalidate
// each other's assumptions, so each such group gets its own Worker and its own bucket.
//
// Credentials land in testvault/.env.sandbox*, never in ../.env: the live suite must not be
// one typo away from pointing at the real vault, and .env is what the production tooling
// reads. Nothing here writes to .env, and nothing here reads a secret out of it except the
// account id, for the comparison that refuses to proceed.
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deployedUrl, requireAbsentWorker, wrangler, wranglerAccount } from "./setup-wrangler.mjs";
import { loadEnvFile, waitForHealth, writeSecretFile } from "./setup-lib.mjs";
import { loadWorkerDeployConfig } from "./worker-config.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DIR = path.join(ROOT, "worker");
const VAULT_DIR = path.join(ROOT, "testvault");

const envFileFor = (suffix) => path.join(VAULT_DIR, suffix === "" ? ".env.sandbox" : `.env.sandbox.${suffix}`);
/**
 * Sandbox names always carry the `-sandbox` marker, never the bare configured name.
 *
 * That marker is the only thing separating a throwaway from production: both live under the
 * same `wrangler.jsonc` name, on different accounts, and `liveConfig()` refuses any URL
 * without it. A sandbox that could be spelled exactly like the real Worker is one typo away
 * from a suite that force-pushes, reroots and re-keys somebody's real notes.
 */
const SANDBOX_MARK = "sandbox";
// The benchmark deploys both of these scripts independently of group records.
function checkGroup(suffix) {
  if (suffix === "naive" || suffix === "naive-purge") {
    throw new Error(`group "${suffix}" is reserved for the benchmark`);
  }
}
const nameFor = (base, suffix) =>
  suffix === "" ? `${base}-${SANDBOX_MARK}` : `${base}-${SANDBOX_MARK}-${suffix}`;
/** Env var suffix: the group name as an identifier, so one process can hold several. */
const varSuffix = (suffix) => (suffix === "" ? "" : `_${suffix.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`);

export function sandboxRunner(account, production, invoke = wrangler) {
  const accountId = account?.id;
  if (!/^[a-f0-9]{32}$/.test(accountId) || !/^[a-f0-9]{32}$/.test(production)) {
    throw new Error("sandbox requires a Wrangler account and a known production account in .env");
  }
  if (production === accountId) throw new Error("refusing to run: the Wrangler login is the PRODUCTION account");
  return (args, options) => invoke(args, { quiet: true, ...options, accountId });
}

export function checkSandbox(record, accountId, script, bucket) {
  if (record.R2DO_SANDBOX_OWNER !== `${accountId}:${script}:${bucket}`) {
    throw new Error(`no matching sandbox ownership record for ${script} and ${bucket}; refusing to change them`);
  }
}

export async function requireHealth(url, poll = waitForHealth) {
  if (!await poll({ workerUrl: url })) throw new Error(`${url}/health not ready; no token minted`);
}

function target(suffix) {
  const base = loadWorkerDeployConfig();
  const account = wranglerAccount(process.env.SANDBOX_ACCOUNT_ID);
  const run = sandboxRunner(account, loadEnvFile(ROOT).CLOUDFLARE_ACCOUNT_ID);
  const record = loadEnvFile(VAULT_DIR, path.basename(envFileFor(suffix)));
  const script = nameFor(base.scriptName, suffix);
  const bucket = nameFor(base.bucket, suffix);
  const identity = `${account.id}:${script}:${bucket}`;
  const bucketOnly = !record.R2DO_SANDBOX_OWNER && record.R2DO_SANDBOX_BUCKET_ONLY === identity;
  return { base, accountId: account.id, run, record, script, bucket, identity, bucketOnly };
}

/**
 * wrangler has no CLI override for an R2 binding, so every variant deploy needs its own
 * config file. Generated from the real one rather than hand-written, so a sandbox cannot
 * quietly drift from the deployment it is standing in for — retention, compatibility date and
 * the Durable Object migration are whatever `worker/wrangler.jsonc` says.
 */
function withConfig(fileName, config, run) {
  const full = path.join(WORKER_DIR, fileName);
  writeFileSync(full, JSON.stringify(config, null, 2), { flag: "wx" });
  try {
    return run(fileName);
  } finally {
    rmSync(full, { force: true });
  }
}

function sandboxConfig(base, suffix) {
  return {
    name: nameFor(base.scriptName, suffix),
    main: "src/index.ts",
    compatibility_date: base.compatibilityDate,
    compatibility_flags: base.compatibilityFlags,
    durable_objects: {
      bindings: [{ name: base.durableObjectBinding, class_name: base.durableObjectClass }],
    },
    migrations: [{ tag: base.migrationTag, new_sqlite_classes: [base.durableObjectClass] }],
    r2_buckets: [{ binding: "VAULT", bucket_name: nameFor(base.bucket, suffix) }],
    vars: base.vars,
    triggers: { crons: [base.cron] },
  };
}

async function deploy(suffix) {
  const { base, accountId, run, record, script, bucket, identity, bucketOnly } = target(suffix);
  console.log(`sandbox account ${accountId.slice(0, 8)}…, Worker "${script}"`);
  const known = Object.keys(record).length > 0;
  const needsWorker = !known || bucketOnly;
  if (needsWorker) requireAbsentWorker(run, script);
  else checkSandbox(record, accountId, script, bucket);
  mkdirSync(VAULT_DIR, { recursive: true, mode: 0o700 });
  const created = run(["r2", "bucket", "create", bucket], { check: false });
  const exists = /already exists|\[code: 10004\]/i.test(created.out);
  if (exists ? !known : created.status !== 0) throw new Error(`cannot provision sandbox bucket ${bucket}`);
  // Creation authorizes reuse of the bucket, never replacement of a Worker.
  if (!known) writeSecretFile(envFileFor(suffix), `R2DO_SANDBOX_BUCKET_ONLY=${identity}\n`);
  const deployed = withConfig(`.sandbox-${suffix || "default"}.jsonc`, sandboxConfig(base, suffix), (file) =>
    run(["deploy", "-c", file], { check: false })
  );
  // Wrangler reports the accepted upload before configuring triggers, which
  // can still fail. An ambiguous failure leaves only the bucket claim.
  const owner = `R2DO_SANDBOX_OWNER=${identity}`;
  const uploaded = /^Uploaded ([a-z0-9-]+) \(\d+\.\d{2} sec\)$/m.exec(deployed.stdout)?.[1] === script;
  if (needsWorker && uploaded) writeSecretFile(envFileFor(suffix), `${owner}\n`);
  if (deployed.status !== 0) throw new Error(`wrangler deploy failed: ${deployed.out}`);
  const url = deployedUrl(deployed.out, script);
  if (needsWorker && !uploaded) writeSecretFile(envFileFor(suffix), `${owner}\n`);
  console.log(`deployed ${url}`);

  // A fresh admin credential every time. The sandbox is disposable; carrying one over would
  // only create something worth protecting.
  const adminToken = randomBytes(32).toString("hex");
  run(["secret", "put", "ADMIN_TOKEN", "--name", script], { input: `${adminToken}\n` });
  await requireHealth(url);

  const minted = await fetch(`${url}/api/tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "live-ui-suite", scopes: ["sync", "reroot"] }),
  });
  if (!minted.ok) throw new Error(`token mint failed with HTTP ${minted.status}: ${await minted.text()}`);
  const accessToken = (await minted.json()).token;
  if (typeof accessToken !== "string" || accessToken === "") throw new Error("mint returned no token");

  const v = varSuffix(suffix);
  writeSecretFile(
    envFileFor(suffix),
    [
      "# Throwaway sandbox credentials for `npm run test:live`. Not production.",
      "# Regenerate with `node scripts/sandbox.mjs`; revoke with `--destroy`.",
      owner,
      `R2DO_LIVE_URL${v}=${url}`,
      `R2DO_LIVE_TOKEN${v}=${accessToken}`,
      `R2DO_SANDBOX_ADMIN${v}=${adminToken}`,
      "",
    ].join("\n")
  );
  console.log(`wrote ${path.relative(ROOT, envFileFor(suffix))} (mode 600)\n\nSANDBOX READY: ${url}`);
}

/**
 * R2 refuses to delete a bucket that still has objects in it, and wrangler cannot list them.
 * So the bucket empties itself: a throwaway Worker bound to it, deployed, invoked, deleted.
 * That costs one extra script for a few seconds and leaves nothing behind, which beats
 * abandoning a bucket of test snapshots on an account that has four unrelated ones.
 */
async function purgeBucket(base, suffix, run) {
  // Every group contains "-sandbox"; this prefix plus hex never can.
  const name = `sandbox-purge-${randomBytes(10).toString("hex")}`;
  requireAbsentWorker(run, name);
  const bucket = nameFor(base.bucket, suffix);
  const secret = randomBytes(16).toString("hex");
  const script = `export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== ${JSON.stringify(secret)}) {
      return new Response("no", { status: 403 });
    }
    let deleted = 0, cursor = undefined;
    do {
      const page = await env.VAULT.list({ cursor, limit: 1000 });
      const keys = page.objects.map((o) => o.key);
      for (let i = 0; i < keys.length; i += 100) await env.VAULT.delete(keys.slice(i, i + 100));
      deleted += keys.length;
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return Response.json({ deleted });
  },
};
`;
  mkdirSync(path.join(WORKER_DIR, "dist"), { recursive: true });
  const scriptFile = path.join(WORKER_DIR, "dist", `${name}.mjs`);
  writeFileSync(scriptFile, script, { flag: "wx", mode: 0o600 });
  let url;
  try {
    const out = withConfig(`.sandbox-purge-${suffix || "default"}.jsonc`, {
      name,
      main: `dist/${name}.mjs`,
      compatibility_date: base.compatibilityDate,
      r2_buckets: [{ binding: "VAULT", bucket_name: bucket }],
    }, (file) => run(["deploy", "-c", file]).out);
    url = deployedUrl(out, name);
  } finally {
    rmSync(scriptFile, { force: true });
  }

  // A fresh deploy is not instantly routable. The purge is not optional, so this waits rather
  // than reporting a bucket as empty that was never actually read.
  let report = null;
  for (let attempt = 0; attempt < 25 && report === null; attempt += 1) {
    const res = await fetch(url, { headers: { authorization: secret }, redirect: "error" });
    if (res.ok) report = await res.json();
    else await new Promise((r) => setTimeout(r, 1000));
  }
  if (report === null) throw new Error(`purge worker never answered — ${bucket} not emptied, nothing deleted`);
  console.log(`purged ${report.deleted} object(s) from ${bucket}`);
  run(["delete", "--name", name, "--force"]);
  return bucket;
}

async function destroy(suffix) {
  const { base, accountId, run, record, script, bucket, bucketOnly } = target(suffix);
  if (bucketOnly) {
    // Do not purge objects or remove an unconfirmed script. R2 itself
    // refuses deletion if anything has been written to the bucket.
    requireAbsentWorker(run, script);
    run(["r2", "bucket", "delete", bucket]);
    console.log(`deleted empty sandbox bucket ${bucket}`);
    return;
  }
  checkSandbox(record, accountId, script, bucket);
  console.log(`tearing down "${script}"`);

  await purgeBucket(base, suffix, run);
  // Deleting the script deletes its Durable Object namespace and its cron trigger with it.
  run(["delete", "--name", script, "--force"]);
  run(["r2", "bucket", "delete", bucket]);
  console.log(`deleted Worker ${script} and bucket ${bucket}`);
}

// Persistent vault keys and archives share this directory. Only a completed teardown
// consumes its own credential file; never remove the directory or even a backup file.
const suffixPattern = /^[a-z][a-z0-9-]{0,24}$/;
export async function teardown(dir, selected, removeDeployment) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const prefix = ".env.sandbox";
  let count = 0;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue;
    const suffix = entry.name === prefix ? "" : entry.name.slice(prefix.length + 1);
    if (entry.name !== prefix && !(entry.name.startsWith(`${prefix}.`) && suffixPattern.test(suffix))) continue;
    if (selected !== null && suffix !== selected) continue;
    checkGroup(suffix);
    await removeDeployment(suffix);
    rmSync(path.join(dir, entry.name));
    count++;
  }
  if (!count) console.log("no sandbox credentials found — nothing to tear down");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const known = ["--destroy", "--all", "--suffix"];
  const unknown = argv.find((a, i) => !known.includes(a) && argv[i - 1] !== "--suffix");
  if (unknown) {
    console.error(`unknown option "${unknown}"\n\nusage: node scripts/sandbox.mjs [--suffix <name>] [--destroy [--all]]`);
    process.exit(1);
  }
  const suffixArg = argv.includes("--suffix") ? (argv[argv.indexOf("--suffix") + 1] ?? "") : "";
  if (argv.filter((a) => a === "--suffix").length > 1 || (argv.includes("--suffix") && !suffixPattern.test(suffixArg))) {
    console.error(`--suffix must be a short lowercase name (Worker and bucket names are built from it)`);
    process.exit(1);
  }

  try {
    checkGroup(suffixArg);
    if (argv.includes("--all") && (!argv.includes("--destroy") || argv.includes("--suffix"))) {
      throw new Error("use --all only with --destroy and without --suffix");
    }
    if (argv.includes("--destroy")) await teardown(VAULT_DIR, argv.includes("--all") ? null : suffixArg, destroy);
    else await deploy(suffixArg);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

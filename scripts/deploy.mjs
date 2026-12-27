#!/usr/bin/env node
// Deploys the worker via the Cloudflare REST API exclusively.
// NEVER use the wrangler CLI here: the local wrangler login belongs to a
// different Cloudflare account. Auth comes from ../.env (CLOUDFLARE_TOKEN).
//
// `deployViaRestLocked()` is exported so scripts/setup.mjs can continue in-process with the
// admin token this creates — Cloudflare never reveals a secret again, so scraping it back
// out of stdout would be the only alternative.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  applyDeploymentName,
  assertNoRenameFork,
  bucketOwnershipClaim,
  ensureR2Bucket,
  ensureWorkerScript,
  deploymentOwnership,
  loadWorkerDeployConfig,
  parseDeploymentName,
} from "./worker-config.mjs";
import {
  cloudflareFailure,
  fingerprint,
  handoffPath,
  handoffPending,
  localBin,
  renderRestDeployCheck,
  resolveDeploymentEnv,
  resolveDeploymentRequest,
  upsertEnvFile,
  verifyAdminToken,
  waitForHealth,
  withDeployLock,
  writeHandoff,
} from "./setup-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DIR = path.join(ROOT, "worker");

/** Source of truth for retained Worker logs on REST deployments. */
export const WORKER_OBSERVABILITY = { enabled: true, head_sampling_rate: 0.01 };

/**
 * Runs the whole REST deployment. Returns the live URL plus a *working* admin token:
 * the stored one when it still matches the deployed secret (`adminTokenKept`), otherwise
 * a fresh one that replaced it. Rotation is safe — access tokens live in the Durable
 * Object — and it is what guarantees every run can issue tokens afterwards.
 */
/**
 * The vault section of the handover file.
 *
 * The admin token mints and revokes access tokens for the whole vault, so it belongs with the
 * bearer rather than only in a dotfile the operator has to know to look in.
 */
export function workerHandoffSection({ url, adminToken, adminTokenKept, bucket, retention, envFile, deploymentName = null }) {
  return [
    "-".repeat(88),
    "  VAULT WORKER",
    "-".repeat(88),
    "",
    `  URL          ${url}`,
    `  R2 bucket    ${bucket}`,
    `  Retention    every snapshot for ${retention.GC_KEEP_DAYS} day(s) (at least the newest ${retention.GC_KEEP_COUNT}),`,
    `               then one a day to ${retention.GC_DAILY_DAYS} day(s), then one a week, kept for ever`,
    "  GC cron      04:00 UTC daily",
    "",
    `  ADMIN_TOKEN  ${adminToken}`,
    `               ${adminTokenKept ? "unchanged from the previous deploy" : "newly issued by this deploy"}`,
    "",
    "  The admin token mints and revokes vault access tokens and triggers GC. It is NOT what a",
    "  device syncs with — those are access tokens, and they are unaffected by any deploy.",
    `  It is also written to ./${envFile}, which the scripts read; this copy is for your own`,
    "  records so you are not depending on a dotfile you might not think to back up.",
    "",
    `  Add a device:  node scripts/access-token.mjs${deploymentName ? ` --vault ${deploymentName}` : ""}`,
    "",
  ].join("\n");
}

// Only Cloudflare's explicit no-subdomain response permits registration (the
// same 10007 that Wrangler checks). Missing fields are not negative evidence.
export async function lookupSubdomain(cf) {
  const res = await cf("/workers/subdomain");
  if (res.status === 404 && res.body?.errors?.[0]?.code === 10007) return null;
  const value = res.body?.result?.subdomain;
  if (res.status !== 200 || !value || !/^[a-z0-9-]+$/.test(value)) throw cloudflareFailure("subdomain", res);
  return value;
}

// Both callers take the deployment lock before reading state and keep it
// through persistence, any agent leg, and credential delivery.
export async function deployViaRestLocked({
  log = console.log,
  confirm = null,
  adoptBucket = false,
  adoptWorker = false,
  migrateRename = false,
  deploymentName = null,
  // Disclosure only: this function never deploys the agent. It states on the confirmation
  // screen that the run intends to, because approving one Worker while two are stood up is
  // approving something other than what happens.
  withAgent = false,
  agentWritable = false,
} = {}) {
  const base = loadWorkerDeployConfig();
  // Validated against the default deployment's own names, so a "second vault" that is really
  // the first one under a different .env file is refused before anything is created.
  const VAULT = deploymentName === null ? null : parseDeploymentName(deploymentName, base);
  const {
    scriptName: SCRIPT_NAME,
    compatibilityDate: COMPAT_DATE,
    compatibilityFlags: COMPAT_FLAGS,
    bucket: BUCKET,
    durableObjectBinding: DO_BINDING,
    durableObjectClass: DO_CLASS,
    migrationTag: MIGRATION_TAG,
    cron: CRON,
    vars: VARS,
  } = VAULT === null ? base : applyDeploymentName(base, VAULT);

  // Account credentials fall back to .env; this deployment's URL, admin token and bucket
  // claim come only from its own file. See `resolveDeploymentEnv`.
  const { env: fileEnv, file: ENV_FILE, stored: record } = resolveDeploymentEnv({ root: ROOT, deploymentName: VAULT });
  const required = (name, hint) => {
    const value = fileEnv[name];
    if (!value) {
      throw new Error(`${name} is not set — add it to .env or the environment (${hint})`);
    }
    return value;
  };

  const TOKEN = required("CLOUDFLARE_TOKEN", "scopes: Workers Scripts:Edit, Workers R2 Storage:Edit");
  const ACCOUNT_ID = required("CLOUDFLARE_ACCOUNT_ID", "Cloudflare dashboard → Workers → Account ID");
  deploymentOwnership(record, ACCOUNT_ID, SCRIPT_NAME);
  const SUBDOMAIN_WANTED = `log-sync-${ACCOUNT_ID.slice(0, 8)}`;
  const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}`;

  async function cf(pathname, init = {}) {
    const res = await fetch(`${API}${pathname}`, {
      ...init,
      headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
    });
    const raw = await res.text();
    let body = null;
    if (raw !== "") {
      try {
        body = JSON.parse(raw);
      } catch {
        throw new Error(`Cloudflare API returned non-JSON HTTP ${res.status} for ${pathname}`);
      }
    }
    return { status: res.status, body };
  }

  // Status and `errors[]` only — never the raw response: see `cloudflareFailure`.
  const fail = (step, detail) => {
    throw cloudflareFailure(step, detail);
  };

  // 1. Bundle -----------------------------------------------------------------
  log("bundling worker...");
  // esbuild's JS API rather than its CLI, because there is no portable way to spawn that
  // CLI. `node_modules/.bin/esbuild` is a `.cmd` shim on Windows (ENOENT unshelled — issue
  // #9), and `node_modules/esbuild/bin/esbuild` cannot stand in for it: esbuild's postinstall
  // REPLACES that file with the raw platform executable, so whether it is JS or a Mach-O/PE
  // binary depends on whether install scripts were allowed to run. The API has no spawn and
  // no shim, so it is the same call on every platform and every install state.
  const esbuild = await import(pathToFileURL(localBin(WORKER_DIR, "esbuild/lib/main.js")).href);
  await esbuild.build({
    absWorkingDir: WORKER_DIR,
    entryPoints: ["src/index.ts"],
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:workers"],
    minify: true,
    outfile: "dist/worker.js",
  });
  const bundled = readFileSync(path.join(WORKER_DIR, "dist", "worker.js"), "utf8");
  log(`bundle: ${(bundled.length / 1024).toFixed(1)} KiB`);

  const metadataBase = {
    main_module: "worker.js",
    compatibility_date: COMPAT_DATE,
    compatibility_flags: COMPAT_FLAGS,
    keep_secrets: true,
    observability: WORKER_OBSERVABILITY,
    bindings: [
      { type: "r2_bucket", name: "VAULT", bucket_name: BUCKET },
      { type: "durable_object_namespace", name: DO_BINDING, class_name: DO_CLASS },
      // Retention. Every upload restates them, so wrangler.jsonc is the single source of
      // truth: there is no way for a deployed Worker to keep a value the tree no longer has.
      ...Object.entries(VARS).map(([name, text]) => ({ type: "plain_text", name, text })),
    ],
  };

  // Which account, which script, which bucket — before anything is created. The wrangler
  // path has always named its target; this one used to create resources on whatever account
  // CLOUDFLARE_ACCOUNT_ID happened to hold. `confirm` is null when setup.mjs already asked.
  const ownedClaim = record.VAULT_BUCKET_OWNED?.trim() || null;
  let subdomain = await lookupSubdomain(cf);
  const worker = deploymentOwnership(record, ACCOUNT_ID, SCRIPT_NAME, subdomain);

  // Before the confirmation screen, not after: a fork is not something to be talked into.
  // Scoped to this deployment's own file — compared against production's `.env`, every named
  // deploy would look like a rename fork of it.
  const changes = assertNoRenameFork({
    scriptName: SCRIPT_NAME,
    bucket: BUCKET,
    accountId: ACCOUNT_ID,
    workerUrl: record.WORKER_URL ?? null,
    bucketOwned: ownedClaim,
    allowRename: migrateRename,
    envFile: ENV_FILE,
  });

  if (changes.length && (adoptBucket || adoptWorker)) throw new Error("migration cannot adopt existing resources");
  if (record.VAULT_WORKER_OWNED && !worker.owned && !changes.length) throw new Error("Worker ownership mismatch");
  if (VAULT !== null) log(`deployment "${VAULT}" — separate vault, credentials in ${ENV_FILE}`);

  if (confirm !== null) {
    const proceed = await confirm(
      renderRestDeployCheck({
        accountId: ACCOUNT_ID,
        scriptName: SCRIPT_NAME,
        bucket: BUCKET,
        bucketOwned: ownedClaim === bucketOwnershipClaim(ACCOUNT_ID, BUCKET),
        adoptBucket,
        adoptWorker,
        retention: VARS,
        deploymentName: VAULT,
        envFile: ENV_FILE,
        withAgent,
        agentWritable,
      })
    );
    if (!proceed) throw new Error("cancelled — nothing was deployed");
  }

  // 2. Storage and workers.dev subdomain (must exist before first upload) ------
  // The script check comes before the bucket is created, so a refusal leaves nothing behind.
  const script = await ensureWorkerScript(cf, SCRIPT_NAME, {
    owned: worker.owned,
    adopt: adoptWorker,
  });
  log(`Worker "${SCRIPT_NAME}": ${script.status}`);

  const bucket = await ensureR2Bucket(cf, BUCKET, {
    accountId: ACCOUNT_ID,
    owned: ownedClaim,
    adopt: adoptBucket,
  });
  log(`R2 bucket "${BUCKET}": ${bucket.status}`);
  // Stated even with --yes, which skips the confirmation screen that would otherwise say it.
  log(
    `GC retention: every snapshot for ${VARS.GC_KEEP_DAYS} day(s) (at least the newest ` +
      `${VARS.GC_KEEP_COUNT}), then one a day to ${VARS.GC_DAILY_DAYS} day(s), then one a week`
  );

  if (!subdomain) {
    log(`registering workers.dev subdomain "${SUBDOMAIN_WANTED}"...`);
    const create = await cf(`/workers/subdomain`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subdomain: SUBDOMAIN_WANTED }),
    });
    if (create.status !== 200) fail("create-subdomain", create);
    subdomain = create.body?.result?.subdomain;
    if (subdomain !== SUBDOMAIN_WANTED) fail("create-subdomain", "unexpected subdomain");
  }

  async function uploadScript(withMigrations) {
    const metadata = withMigrations
      ? {
          ...metadataBase,
          migrations: { new_tag: MIGRATION_TAG, new_sqlite_classes: [DO_CLASS] },
        }
      : metadataBase;
    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
    form.append(
      "worker.js",
      new Blob([bundled], { type: "application/javascript+module" }),
      "worker.js"
    );
    return cf(`/workers/scripts/${SCRIPT_NAME}`, { method: "PUT", body: form });
  }

  log("uploading script...");
  let up = await uploadScript(true);
  if (up.status !== 200 && JSON.stringify(up.body ?? "").includes("migration")) {
    log("migration tag already applied, retrying without migrations...");
    up = await uploadScript(false);
  }
  if (up.status !== 200) fail("upload", up);
  log("script uploaded");

  // 3. per-script workers.dev routing -----------------------------------------
  const enable = await cf(`/workers/scripts/${SCRIPT_NAME}/subdomain`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, previews_enabled: false }),
  });
  if (enable.status !== 200) fail("enable-subdomain", enable);

  // 4. GC cron ----------------------------------------------------------------
  const cron = await cf(`/workers/scripts/${SCRIPT_NAME}/schedules`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([{ cron: CRON }]),
  });
  if (cron.status !== 200) fail("cron", cron);

  // 5. Smoke test -------------------------------------------------------------
  const url = `https://${SCRIPT_NAME}.${subdomain}.workers.dev`;
  log(`smoke testing ${url}/health ...`);
  if (!(await waitForHealth({ workerUrl: url }))) {
    fail("smoke", `${url}/health did not return {"ok":true} within 60s`);
  }

  // 6. Admin secret — after the smoke test, so a stored credential is always checked
  // against a URL that answers. Reuse it when it still matches; rotate otherwise.
  const secrets = await cf(`/workers/scripts/${SCRIPT_NAME}/secrets`);
  if (secrets.status !== 200) fail("list-secrets", secrets);
  const hasAdmin = (secrets.body.result ?? []).some((s) => s.name === "ADMIN_TOKEN");
  const stored = fileEnv.ADMIN_TOKEN?.trim() || null;
  let adminToken = null;
  let adminTokenKept = false;
  // An uncollected handover file names this credential, so rotating under it would leave the
  // operator holding a document that no longer opens anything. Once the file is gone the
  // handover is done, and a fresh deploy is entitled to a fresh credential.
  const collected = !handoffPending(ROOT, VAULT);
  if (collected && hasAdmin) {
    log("previous credentials were collected — rotating the admin token");
  } else if (hasAdmin && stored) {
    if (await verifyAdminToken({ workerUrl: url, adminToken: stored })) {
      adminToken = stored;
      adminTokenKept = true;
      log("ADMIN_TOKEN secret unchanged — the stored credential still matches");
    } else {
      log("stored ADMIN_TOKEN is stale — rotating the secret (access tokens are unaffected)");
    }
  } else if (hasAdmin) {
    log("no stored ADMIN_TOKEN for the existing secret — rotating it");
  }
  if (adminToken === null) {
    adminToken = randomBytes(32).toString("hex");
    const put = await cf(`/workers/scripts/${SCRIPT_NAME}/secrets`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ADMIN_TOKEN", text: adminToken, type: "secret_text" }),
    });
    if (put.status !== 200 && put.status !== 201) fail("put-secret", put);
  }

  return {
    url,
    adminToken,
    adminTokenKept,
    bucketClaim: bucket.claim,
    workerClaim: worker.claim,
    envFile: ENV_FILE,
    deploymentName: VAULT,
    bucketName: BUCKET,
    retention: VARS,
  };
}

/** Prints the target and waits for a yes. No terminal means no unattended provisioning. */
async function askToProceed(text) {
  console.log(text);
  if (!process.stdin.isTTY) {
    console.error("no terminal to confirm on — re-run with --yes if this target is correct");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question("Deploy to this target? [y/N] ", resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try {
    const argv = process.argv.slice(2);
    const adoptBucket = argv.includes("--adopt-bucket");
    const adoptWorker = argv.includes("--adopt-worker");
    const assumeYes = argv.includes("--yes") || argv.includes("-y");
    const migrateRename = argv.includes("--migrate-rename");
    // Off unless asked for. The agent is a SECOND Worker holding the vault master key — the
    // one secret the sync Worker never sees — so it is never a side effect of deploying the
    // vault. `--agent` is the whole opt-in.
    const withAgent = argv.includes("--agent");
    const agentWritable = argv.includes("--agent-writable");
    const known = [
      "--adopt-bucket",
      "--adopt-worker",
      "--yes",
      "-y",
      "--migrate-rename",
      "--vault",
      "--agent",
      "--agent-writable",
    ];
    const unknown = argv.find((a, i) => !known.includes(a) && argv[i - 1] !== "--vault");
    if (unknown) {
      throw new Error(
        `unknown option "${unknown}"\n\n` +
          "usage: node scripts/deploy.mjs [--vault <name>] [--adopt-bucket] [--adopt-worker]\n" +
          "                               [--migrate-rename] [--agent [--agent-writable]] [--yes]"
      );
    }
    // Stated rather than silently ignored: asking for write tools without asking for the agent
    // reads as "capture is on", and getting a read-only agent instead would be a nasty surprise
    // in the other direction.
    if (agentWritable && !withAgent) {
      throw new Error("--agent-writable does nothing without --agent");
    }
    if (argv.filter((arg) => arg === "--vault").length > 1) throw new Error("pass --vault once");
    const vaultFlag = argv.includes("--vault") ? (argv[argv.indexOf("--vault") + 1] ?? "") : null;
    if (vaultFlag !== null && (vaultFlag === "" || vaultFlag.startsWith("--"))) {
      throw new Error("--vault needs a name");
    }
    const { requested: deploymentName, source } = resolveDeploymentRequest({ flag: vaultFlag });
    // Said out loud before anything is created: a VAULT_NAME left exported in an old shell
    // would otherwise redirect the deploy to another vault with nothing on screen saying so.
    if (deploymentName !== null) {
      console.log(`deploying vault "${deploymentName}" (from ${source})`);
    }
    // --migrate-rename is never implied by --yes. Skipping the confirmation screen is a
    // statement about typing; standing up a second deployment is not.
    if (migrateRename && assumeYes) {
      throw new Error("--migrate-rename cannot be combined with --yes: confirm the target by hand");
    }
    // Before anything is created, so a refusal leaves nothing behind — the same ordering rule
    // the Worker-name check follows.
    //
    // The agent reads its vault's identity from `.env.<name>` alone, which production does not
    // have: production is `.env`. That is not a gap to paper over. Standing an agent over
    // production means handing the production master key to a Worker secret, and the ordered
    // precondition for that — getting the vault's credential-bearing folders out of the synced
    // set — is an owner action that is still open. So this refuses rather than inventing a
    // path to it.
    if (withAgent && deploymentName === null) {
      throw new Error(
        "--agent needs --vault <name>: the agent reads .env.<name>, and production keeps its\n" +
          "identity in .env. Deploying an agent over production would put the production master\n" +
          "key into a Worker secret, and the precondition for that — getting credential-bearing\n" +
          "folders out of the synced set — is an open owner action. Nothing was deployed."
      );
    }

    if (deploymentName !== null) parseDeploymentName(deploymentName, loadWorkerDeployConfig());
    await withDeployLock(ROOT, deploymentName, async () => {
      const { url, adminToken, adminTokenKept, bucketClaim, workerClaim, envFile, bucketName, retention } =
        await deployViaRestLocked({
          adoptBucket,
          adoptWorker,
          migrateRename,
          deploymentName,
          withAgent,
          agentWritable,
          confirm: assumeYes ? null : askToProceed,
        });
      // The admin credential still goes to the deployment's env file, because the helper scripts
      // (access-token.mjs, setup.mjs) read it there. It is ALSO written to the handover file
      // below: a value nobody is told about is a value nobody backs up. The bucket claim records that this checkout provisioned that storage, so a
      // later redeploy is an ordinary reuse rather than an unexplained adoption. A named vault
      // writes to .env.<name>: overwriting .env would replace production's identity with it.
      upsertEnvFile(
        ROOT,
        {
          WORKER_URL: url,
          VAULT_WORKER_OWNED: workerClaim,
          ADMIN_TOKEN: adminToken,
          ...(bucketClaim ? { VAULT_BUCKET_OWNED: bucketClaim } : {}),
        },
        envFile
      );
      console.log(`admin credential ${adminTokenKept ? "unchanged" : "rotated"} — ./${envFile} updated (WORKER_URL, ADMIN_TOKEN)`);
      console.log(`admin token fingerprint ${fingerprint(adminToken)} (a hash — the value is in the file named below)`);
      console.log(`\nDEPLOYED: ${url}`);

      // Collected as sections and written once, at the very end. Two files, or a file written
      // before the agent runs, is how an operator ends up hunting for the other half.
      const sections = {
        vault: workerHandoffSection({
          url,
          adminToken,
          adminTokenKept,
          bucket: bucketName,
          retention,
          envFile,
          deploymentName,
        }),
      };

      // Second, and only on request. Imported here rather than at the top so the ordinary deploy
      // never loads the agent's bundler path at all, and so a syntax error in the agent script
      // cannot break a vault deploy that was not asking for one.
      if (withAgent) {
        console.log(`\n--- agent (--agent) ---`);

        // The vault deploy already succeeded and its env file is written, which is what the
        // agent deploy reads. A failure past this point leaves a working vault and no agent —
        // said plainly, because "deploy failed" after "DEPLOYED" is otherwise ambiguous.
        try {
          const { deployAgentLocked, mcpSetupInstructions } = await import("./deploy-agent.mjs");
          const result = await deployAgentLocked({
            vault: deploymentName,
            writable: agentWritable,
            rotateBearer: false,
            name: null,
          });
          sections.mcp = result.handoff;
          console.log(
            mcpSetupInstructions({
              ...result,
              handoffFile: path.relative(ROOT, handoffPath(ROOT, deploymentName)),
            })
          );
        } catch (error) {
          console.error(
            `\nthe vault deployed, but its agent did not: ${error instanceof Error ? error.message : error}` +
              `\nThe vault at ${url} is live and unaffected. Re-run just the agent with:` +
              `\n  node scripts/deploy-agent.mjs --vault ${deploymentName}${agentWritable ? " --writable" : ""}`
          );
          // The vault's own credentials still have to be handed over: it deployed, and its admin
          // token may have just rotated. Exiting without this file would leave the operator with
          // a live vault, a changed credential, and nothing telling them where it went.
          const partial = writeHandoff(ROOT, deploymentName, sections);
          console.error(`\nThe vault's credentials are in ${path.relative(ROOT, partial)}.`);
          process.exitCode = 1;
          return;
        }
      }

      const handoffFile = writeHandoff(ROOT, deploymentName, sections);
      console.log(
        `\n  CREDENTIALS AND CONNECTOR SETTINGS:  ${path.relative(ROOT, handoffFile)}` +
          "\n\nOne file, 0600 and gitignored, with everything you would otherwise have to assemble." +
          "\nStore the values somewhere safe and delete it. While it exists a redeploy keeps every" +
          "\ncredential it names; once it is gone, the next deploy issues fresh ones."
      );
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

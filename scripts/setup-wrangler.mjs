// The wrangler branch of scripts/setup.mjs, kept separate so it can be tested.
//
// Every effect goes through the injected `run` (one wrangler invocation), `log`, `confirm`
// and `randomHex`, so the branch that decides *what* wrangler is asked to do — and, more
// importantly, what it is NOT asked to do — is exercised without a Cloudflare account.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { devNull } from "node:os";
import path from "node:path";
import { assertNoRenameFork, bucketOwnershipClaim, deploymentOwnership } from "./worker-config.mjs";
import { ROOT, listAccessTokens, localBin, parseWranglerAccount, WRANGLER_CMD, renderAccountCheck, verifyAdminToken } from "./setup-lib.mjs";

/** Thrown for a condition the user has to resolve; setup.mjs turns it into a clean exit. */
export class SetupError extends Error {}

// Keep the user's login directory, OS keyring and proxy. Never forward
// ambient credentials, target overrides, Node preloads or debug settings.
function wranglerEnv(accountId) {
  const env = { WRANGLER_LOG_SANITIZE: "true", WRANGLER_WRITE_LOGS: "false", WRANGLER_SEND_METRICS: "false" };
  for (const key of [
    "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS", "PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (accountId) env.CLOUDFLARE_ACCOUNT_ID = accountId;
  return env;
}

export function wrangler(args, { accountId, input, check = true, quiet = false } = {}) {
  if (!accountId && args[0] !== "whoami") throw new SetupError("missing Wrangler account");
  const cwd = path.join(ROOT, "worker");
  const bin = localBin(cwd, "wrangler/bin/wrangler.js");
  // Validate and deploy the very same config. An ambient environment can
  // otherwise select a different Worker and account_id than its top level.
  const config = args.includes("-c") ? [] : ["-c", "wrangler.jsonc"];
  // Otherwise Wrangler merges the project's dotenv files back into the child.
  const res = spawnSync(process.execPath, [bin, ...args, ...config, "--env-file", devNull], {
    cwd, input, encoding: "utf8",
    env: wranglerEnv(accountId),
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (res.error) throw res.error;
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  if (!quiet && out.trim()) console.log(out.trim());
  if (check && res.status !== 0) {
    const detail = input === undefined ? `: ${out}` : "";
    throw new SetupError(`wrangler ${args[0]} exited ${res.status}${detail}`);
  }
  return { status: res.status, out, stdout: res.stdout };
}

export function wranglerAccount(selected) {
  const res = wrangler(["whoami", "--json"], { check: false, quiet: true });
  if (res.status !== 0) return null;
  return parseWranglerAccount(res.stdout, selected);
}

export function requireAbsentWorker(run, name) {
  const probe = run(["secret", "list", "--name", name], { check: false, quiet: true });
  if (probe.status === 0) throw new SetupError(`Worker "${name}" already exists; refusing to replace it`);
  if (!probe.out.includes(`Worker "${name}" not found.`)) throw new SetupError(`cannot verify Worker "${name}" is absent`);
}

export function deployedUrl(out, script) {
  const urls = out.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev(?=\s|$)/gi) ?? [];
  if (urls.length !== 1 || !urls[0].startsWith(`https://${script}.`)) {
    throw new SetupError(`no unique workers.dev URL for "${script}"; setup will not guess the host`);
  }
  return urls[0];
}

// Match Wrangler's proxy handling for the additional proof requests.
function proofFetch(fetchImpl) {
  let dispatcher;
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
    const require = createRequire(localBin(path.join(ROOT, "worker"), "wrangler/bin/wrangler.js"));
    const { EnvHttpProxyAgent } = require("undici");
    dispatcher = new EnvHttpProxyAgent();
  }
  return (url, init) => fetchImpl(url, { ...init, redirect: "error", dispatcher });
}

// The CLI can list memberships but not associate a workers.dev host with one.
// Use the same Wrangler login for read-only metadata, never a REST credential
// from another deployment. The token travels only through a private pipe;
// wranglerEnv also disables the CLI's on-disk copy of console output.
function wranglerReader(run, accountId, fetchImpl) {
  const unavailable = (what) => new SetupError(`cannot verify ${what} via Wrangler; use REST setup (--token)`);
  let token;
  try {
    const auth = run(["auth", "token", "--json"], { check: false, quiet: true });
    if (auth.status === 0) {
      const login = JSON.parse(auth.stdout);
      if (login.type === "oauth") token = login.token;
    }
  } catch {
    // Do not propagate JSON parse errors containing credential fragments.
  }
  if (typeof token !== "string" || !token) throw unavailable("the current login");
  return async (pathname) => {
    try {
      const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${accountId}${pathname}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.status === 200) {
        const body = await res.json();
        if (body?.success !== false && body?.result) return body.result;
      }
    } catch {
      // Neither the auth response nor the API response is safe to print.
    }
    throw unavailable(pathname);
  };
}

async function proveWranglerRecord({ run, accountId, config, stored, fetchImpl, adoptBucket }) {
  const get = wranglerReader(run, accountId, fetchImpl);
  const { subdomain } = await get("/workers/subdomain");
  const url = stored.WORKER_URL.replace(/\/+$/, "");
  if (typeof subdomain !== "string" || !/^[a-z0-9-]+$/.test(subdomain)) {
    throw new SetupError("cannot verify the Wrangler subdomain; use REST setup (--token)");
  }
  if (url !== `https://${config.scriptName}.${subdomain}.workers.dev`) {
    throw new SetupError("recorded Worker URL does not match the selected account's workers.dev subdomain and script");
  }
  if (!stored.VAULT_WORKER_OWNED) {
    // Only send the recorded admin credential after establishing the exact host.
    if (!stored.ADMIN_TOKEN) throw new SetupError("missing recorded admin credential");
    try {
      await listAccessTokens({ workerUrl: url, adminToken: stored.ADMIN_TOKEN, fetchImpl });
    } catch {
      throw new SetupError("cannot verify the recorded admin credential at the recorded Worker URL");
    }
    if (!adoptBucket) {
      const settings = await get(`/workers/scripts/${encodeURIComponent(config.scriptName)}/settings`);
      if (!Array.isArray(settings.bindings)) throw new SetupError("cannot verify Wrangler bindings; use REST setup (--token)");
      if (!settings.bindings.some((b) => b.type === "r2_bucket" && b.name === "VAULT" && b.bucket_name === config.bucket)) {
        throw new SetupError("Worker VAULT binding does not match the configured bucket; verify before using --adopt-bucket");
      }
    }
  }
  return url;
}

/**
 * Deploys with the wrangler CLI and returns `{url, adminToken, adminTokenKept}` —
 * `adminToken` is always a working credential: the stored one when it still matches the
 * deployed secret, otherwise a fresh one that replaced it.
 *
 * `run(args, opts)` must return `{status, out}` for one wrangler invocation.
 */
export async function deployViaWrangler({
  config,
  account = null,
  assumeYes = false,
  conflict = false,
  storedAdminToken = null,
  run: invoke,
  stored = {},
  adoptBucket = false,
  adoptWorker = false,
  log = console.log,
  confirm = async () => false,
  randomHex,
  fetchImpl = fetch,
}) {
  // Setup never logs wrangler in or out. Which credentials provision your infrastructure is
  // the one decision that must stay in the user's hands — and a login this script triggered
  // would also silently replace whatever session was already there.
  if (!account) {
    throw new SetupError(
      `wrangler is not logged in. Run \`${WRANGLER_CMD} login\` yourself (or\n` +
        `\`${WRANGLER_CMD} logout && ${WRANGLER_CMD} login\` to switch accounts), then re-run setup.`
    );
  }

  // Naming the account before the first write is the whole safety story of this path:
  // `wrangler login` persists, so the CLI is often still pointed at an earlier account.
  const accountId = account.id;
  const run = (args, opts) => invoke(args, { ...opts, accountId });
  const worker = deploymentOwnership(stored, accountId, config.scriptName);
  const bucketClaim = bucketOwnershipClaim(accountId, config.bucket);
  assertNoRenameFork({ ...config, accountId, workerUrl: stored.WORKER_URL, bucketOwned: stored.VAULT_BUCKET_OWNED });
  if (stored.VAULT_WORKER_OWNED && !worker.owned) throw new SetupError("Worker ownership mismatch");
  if (adoptWorker) log("--adopt-worker: REPLACE existing Worker code, bindings and cron");
  if (adoptBucket) log("--adopt-bucket: use existing storage; GC may delete data in it");
  log(renderAccountCheck({ account: account.label, scriptName: config.scriptName, bucket: config.bucket, conflict }));
  if (!assumeYes && !(await confirm("Deploy to this account?"))) {
    throw new SetupError(
      `cancelled — switch accounts with \`${WRANGLER_CMD} logout && ${WRANGLER_CMD} login\`, then re-run`
    );
  }

  const checkedFetch = proofFetch(fetchImpl);
  const recordedUrl = stored.WORKER_URL
    ? await proveWranglerRecord({ run, accountId, config, stored, fetchImpl: checkedFetch, adoptBucket })
    : null;
  const upgraded = recordedUrl && !stored.VAULT_WORKER_OWNED;
  if (upgraded) storedAdminToken = stored.ADMIN_TOKEN;
  if (!worker.owned && !upgraded && !adoptWorker) requireAbsentWorker(run, config.scriptName);

  // R2 bucket: create-if-missing. wrangler has no "ensure", so an existing bucket comes
  // back as an error that must be told apart from a real failure.
  log(`ensuring R2 bucket "${config.bucket}"...`);
  const bucket = run(["r2", "bucket", "create", config.bucket], { check: false, quiet: true });
  const exists = /already exists|\[code: 10004\]/i.test(bucket.out);
  if (exists && !adoptBucket && !upgraded && stored.VAULT_BUCKET_OWNED !== bucketClaim) {
    throw new SetupError("unclaimed existing bucket; verify its contents before using --adopt-bucket");
  }
  if (bucket.status !== 0 && !exists) {
    throw new SetupError(`could not create R2 bucket "${config.bucket}":\n${bucket.out.trim()}`);
  }
  log(bucket.status === 0 ? "  created" : "  already exists");

  log("deploying worker...");
  const deployed = run(["deploy"]);
  const url = deployedUrl(deployed.out, config.scriptName);
  if (recordedUrl && url !== recordedUrl) throw new SetupError("deployment URL differs from the verified Worker");

  // A secret can never be read back, so on a redeploy the stored copy is the only way to
  // keep the existing ADMIN_TOKEN. When it is absent or stale, the secret is rotated:
  // that credential is script-plumbing, and access tokens live in the Durable Object,
  // so a rotation never breaks a device — but a run that ends without a working admin
  // credential would end without the access token the user came for.
  const listed = run(["secret", "list"], { check: false, quiet: true });
  if (listed.status !== 0) throw new SetupError("could not list Worker secrets");
  const secretExists = /"?name"?\s*:?\s*"?ADMIN_TOKEN/i.test(listed.out);
  let adminToken = null;
  let adminTokenKept = false;
  if (secretExists && storedAdminToken) {
    log("checking the stored admin credential against the deployed secret...");
    if (await verifyAdminToken({ workerUrl: url, adminToken: storedAdminToken, fetchImpl: checkedFetch })) {
      adminToken = storedAdminToken;
      adminTokenKept = true;
      log("  still valid, keeping it");
    } else if (!upgraded) {
      log("  stale — rotating the secret (existing access tokens are unaffected)");
    }
  } else if (secretExists && !upgraded) {
    log("no stored admin credential for the existing secret — rotating it");
  }
  if (adminToken === null) {
    if (upgraded) throw new SetupError("verified admin credential no longer available; refusing to rotate it");
    adminToken = randomHex();
    log("setting the ADMIN_TOKEN secret...");
    run(["secret", "put", "ADMIN_TOKEN"], { input: `${adminToken}\n`, quiet: true });
  }

  return { url, adminToken, adminTokenKept, workerClaim: worker.claim, bucketClaim };
}

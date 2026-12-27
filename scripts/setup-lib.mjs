// Pieces shared by scripts/setup.mjs, scripts/deploy.mjs and scripts/access-token.mjs.
//
// Everything here is either pure or takes its `fetch` as an argument, so the parts that
// decide *what* setup does (which credentials, which words the user is told) are unit
// tested without touching a Cloudflare account.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fsyncSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEPLOYMENT_NAME_RE } from "./worker-config.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const WIDE = "═".repeat(72);
const THIN = "─".repeat(72);

/**
 * Path to a locally installed CLI's own JS entrypoint, to be run as
 * `spawnSync(process.execPath, [localBin(dir, …), ...args])` — never the `node_modules/.bin`
 * shim, and never through a shell.
 *
 * On Windows npm writes the shim as `wrangler.cmd`; the extensionless `.bin/wrangler` is an
 * sh script, so spawning it fails with ENOENT (reported as issue #9). Naming the `.cmd`
 * instead does not help either: since CVE-2024-27980 Node refuses to spawn a `.cmd`/`.bat`
 * without `shell: true`, and `shell: true` would hand every argument to cmd.exe to re-parse —
 * bucket names, worker names and account ids on the same command line as a Cloudflare admin
 * credential. Running the entrypoint under the current Node needs no shell on any platform,
 * so no argument is ever reinterpreted.
 */
export function localBin(dir, entry) {
  return path.join(dir, "node_modules", ...entry.split("/"));
}

/**
 * How the user is told to run wrangler themselves. Spelled as a `node` invocation of the
 * pinned devDependency for the same reason `localBin` exists: `./worker/node_modules/.bin/…`
 * is not a runnable path in cmd.exe or PowerShell, and `npx wrangler` would resolve to
 * whatever the registry serves today rather than the version this repo was tested against.
 */
export const WRANGLER_CMD = "node worker/node_modules/wrangler/bin/wrangler.js";

/**
 * Splits a config file into lines regardless of who wrote it. A `.env` created on Windows
 * has CRLF endings, and a bare `split("\n")` leaves `\r` on the end of every line — which
 * `loadEnvFile`'s `$`-anchored regex cannot match at all (`.` does not match `\r`), so the
 * file parses to nothing at all rather than to slightly wrong values.
 */
const splitLines = (text) => text.split(/\r?\n/);

/** `.env` values, if the file exists. Real environment variables take precedence. */
/**
 * Values that are safe to write bare: no whitespace, no glob or shell metacharacters.
 *
 * These files are `source`d by hand all the time — every runbook in this repo starts with
 * `. ./.env.<vault>` — so a value the shell would expand is not merely ugly, it makes the file
 * unusable. A deny list is the first value this writes with a space and a glob in it, and it
 * broke sourcing outright: zsh answered "no matches found" and set nothing at all.
 */
const BARE_ENV_VALUE = /^[A-Za-z0-9_./:@+-]*$/;

export function quoteEnvValue(value) {
  const text = String(value);
  if (BARE_ENV_VALUE.test(text)) return text;
  // POSIX single-quoting: everything is literal inside, and an embedded quote is closed,
  // escaped and reopened. Survives globs, spaces, $, and emoji alike.
  return `'${text.replace(/'/g, "'\\''")}'`;
}

export function unquoteEnvValue(text) {
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/'\\''/g, "'");
  }
  // Double quotes are not written by this module; accepted because a hand-edited file may use
  // them, and stripping one pair is what this has always done.
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1);
  return text;
}

export function loadEnvFile(root = ROOT, fileName = ".env") {
  const out = {};
  try {
    for (const line of splitLines(readFileSync(path.join(root, fileName), "utf8"))) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (m) out[m[1]] = unquoteEnvValue(m[2].trim());
    }
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
    // No .env: everything must then come from the environment, checked by callers.
  }
  return out;
}

/**
 * The error a failed Cloudflare API step raises: the step, the HTTP status, and each entry of
 * the response's `errors[]` as `code: message` — nothing else from the response.
 *
 * Those requests carry the master key, tokens and the admin credential, and the full body
 * (`result`, `messages`, anything an endpoint chooses to echo) is not ours to vouch for, so it
 * is never printed. A body that is not the Cloudflare envelope yields the status alone. A plain
 * string detail is this script's own message and is passed through.
 */
export function cloudflareFailure(step, detail) {
  if (typeof detail === "string") return new Error(`FAIL [${step}]: ${detail}`);
  const status = typeof detail?.status === "number" ? `HTTP ${detail.status}` : "no HTTP status";
  const errors = Array.isArray(detail?.body?.errors) ? detail.body.errors : [];
  const lines = errors.map((entry) => {
    const code = typeof entry?.code === "number" || typeof entry?.code === "string" ? String(entry.code) : "?";
    const message = typeof entry?.message === "string" ? entry.message : "";
    return `  ${code}: ${message}`;
  });
  return new Error([`FAIL [${step}]: ${status}`, ...lines].join("\n"));
}

// A bucket claim names storage, not the Worker whose commit log can safely
// collect it. Both deployment paths check the installed binding before reuse.
export function assertVaultBinding(settings, bucket) {
  if (!Array.isArray(settings?.bindings) || !settings.bindings.some((binding) =>
    binding?.type === "r2_bucket" && binding.name === "VAULT" && binding.bucket_name === bucket
  )) {
    throw new Error(`Worker VAULT binding does not match bucket "${bucket}"; verify before using --adopt-bucket`);
  }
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

// Never truncate the last good copy or publish a secret through a pre-existing
// inode. The random sibling stays on the same volume for atomic replacement.
export function writeSecretFile(file, text) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return file;
}

/**
 * Writes `values` into `root`/.env, replacing existing assignments in place and appending
 * the rest. Every other line — comments, unrelated keys — is preserved verbatim: this file
 * also carries the user's Cloudflare credentials, which setup must never touch.
 *
 * This is how the admin credential stays out of the user's hands entirely: setup stores
 * what the helper scripts need, and nobody has to copy secrets anywhere.
 */
export function upsertEnvFile(root, values, fileName = ".env") {
  const file = path.join(root, fileName);
  if (path.basename(file).toLowerCase() === ".env.example") throw new Error("reserved template filename");
  const lines = existsSync(file) ? splitLines(readFileSync(file, "utf8")) : [];
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();

  const pending = new Map(Object.entries(values));
  const updated = lines.map((line) => {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=/);
    if (!m || !Object.hasOwn(values, m[1])) return line;
    const next = `${m[1]}=${quoteEnvValue(values[m[1]])}`;
    pending.delete(m[1]);
    return next;
  });
  for (const [key, value] of pending) updated.push(`${key}=${quoteEnvValue(value)}`);

  // Tightened before the write, not after: this is about to hold an admin token and a
  // vault-wide access token, and an existing file keeps the mode it was found with.
  return writeSecretFile(file, `${updated.join("\n")}\n`);
}

// --- deployment identity ------------------------------------------------------
// A named deployment is a second vault on the same Cloudflare account: same credentials,
// entirely separate Worker, bucket, Durable Object and head.

/** Which deployment a value describes, rather than which account it authenticates to. */
export const DEPLOYMENT_IDENTITY_KEYS = ["WORKER_URL", "ADMIN_TOKEN", "VAULT_BUCKET_OWNED"];
/** Which account to talk to. Shared by every deployment made from this checkout. */
export const ACCOUNT_CREDENTIAL_KEYS = ["CLOUDFLARE_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];

/**
 * `.env` for the default deployment, `.env.<name>` for a named one.
 *
 * The name is re-checked here even though callers validate it, because this is where it stops
 * being a label and becomes a path that gets WRITTEN — a `..` or a slash reaching this point
 * would have `upsertEnvFile` overwrite a file outside the repo with a Cloudflare admin token
 * in it. Cheap invariant, catastrophic if absent, so it is asserted rather than assumed.
 */
export function deploymentEnvFile(deploymentName = null) {
  if (deploymentName === null) return ".env";
  if (deploymentName === "example" || typeof deploymentName !== "string" || !DEPLOYMENT_NAME_RE.test(deploymentName)) {
    throw new Error(`unusable deployment name ${JSON.stringify(deploymentName)} — it names a file`);
  }
  return `.env.${deploymentName}`;
}

/**
 * Resolves the environment one deployment runs under, and says which file owns it.
 *
 * The split is the whole point, and it is not symmetric:
 *
 * - **Account credentials** fall back to `.env`. A second vault normally lives on the same
 *   account, and making the user copy their Cloudflare token into every file would spread a
 *   credential across the disk for nothing.
 * - **Deployment identity** comes from the named file ALONE — not from `.env`, and not from
 *   the real environment either. `.env` holds production's `WORKER_URL`, `ADMIN_TOKEN` and
 *   `VAULT_BUCKET_OWNED`; inheriting any of them would point a named deploy's fork guard,
 *   admin credential and bucket claim at a vault that is not this one. On the very first
 *   named deploy, when `.env.<name>` does not exist yet, the correct answer is that this
 *   deployment has no identity yet — an inherited `WORKER_URL` would instead make the fork
 *   guard refuse the deploy as a rename of production.
 *
 * The default deployment keeps exactly the precedence it always had: environment, then `.env`.
 */
export function resolveDeploymentEnv({
  root = ROOT,
  deploymentName = null,
  processEnv = process.env,
} = {}) {
  const file = deploymentEnvFile(deploymentName);
  const fromEnv = (key) => {
    const value = processEnv[key];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  };

  if (deploymentName === null) {
    const stored = loadEnvFile(root);
    const env = { ...stored };
    for (const key of [...ACCOUNT_CREDENTIAL_KEYS, ...DEPLOYMENT_IDENTITY_KEYS]) {
      const value = fromEnv(key);
      if (value !== undefined) env[key] = value;
    }
    return { file, deploymentName, scoped: false, stored, env };
  }

  const account = loadEnvFile(root);
  const own = loadEnvFile(root, file);
  const env = {};
  for (const key of ACCOUNT_CREDENTIAL_KEYS) {
    const value = fromEnv(key) ?? own[key] ?? account[key];
    if (value !== undefined) env[key] = value;
  }
  for (const key of DEPLOYMENT_IDENTITY_KEYS) {
    if (own[key] !== undefined) env[key] = own[key];
  }
  return { file, deploymentName, scoped: true, stored: own, env };
}

/**
 * Which deployment this invocation is for: an explicit flag, else `VAULT_NAME`, else the
 * default. Returned unvalidated — `parseDeploymentName` needs the parsed config to know what
 * the default deployment is called, and that is the caller's to load.
 *
 * The environment is honoured because a second vault is usually driven from a script, and
 * refused silence is the risk: an exported `VAULT_NAME` left over from an earlier shell
 * would otherwise redirect a deploy to another vault with nothing said. Every caller here
 * announces the resolved deployment and its file before it creates anything.
 */
export function resolveDeploymentRequest({ flag = null, processEnv = process.env } = {}) {
  if (flag !== null) {
    if (typeof flag !== "string" || !flag.trim()) throw new Error("--vault needs a name");
    return { requested: flag.trim(), source: "--vault" };
  }
  const fromEnv = processEnv.VAULT_NAME;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") {
    return { requested: fromEnv.trim(), source: "VAULT_NAME" };
  }
  return { requested: null, source: null };
}

function isLoopbackHostname(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host === "::1") return true;
  const octets = host.split(".");
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  );
}

/** Normalizes a credential-bearing endpoint and refuses plaintext transport off loopback. */
export function normalizeWorkerUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value).trim());
  } catch {
    throw new Error("WORKER_URL must be a valid http(s) URL");
  }
  if (parsed.username || parsed.password) throw new Error("WORKER_URL must not contain credentials");
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("WORKER_URL must be http(s)");
  }
  if (parsed.protocol === "http:" && !isLoopbackHostname(parsed.hostname)) {
    throw new Error("WORKER_URL must use HTTPS (HTTP is allowed only for explicit loopback hosts)");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export const SETUP_USAGE = `usage: node scripts/setup.mjs [options]

  --wrangler         deploy with the wrangler CLI (its own login decides the account)
  --token            deploy with the Cloudflare REST API (CLOUDFLARE_TOKEN + CLOUDFLARE_ACCOUNT_ID)
  --vault <name>     stand up a SEPARATE second vault under that name (REST path only;
                     also settable as VAULT_NAME). Worker, R2 bucket and Durable Object
                     are all its own, and its credentials live in .env.<name>.
  --name <label>     label for the access token (default: vault)
  --out <file>       write the access token to a 0600 JSON file instead of printing it
  --print-token      print the token even when stdout is not a terminal
  --adopt-bucket     use an existing R2 bucket of the configured name
  --adopt-worker     upload over an unclaimed Worker of that name. REPLACES
                     that Worker's code, bindings and cron.
  --yes              do not prompt for confirmation (the target account is still printed)
  --help

With neither --wrangler nor --token the path is chosen from what is configured, and the
choice is always announced before anything is created. Setup never logs wrangler in or
out — it reads who you are and stops if that is not who you want.

Without --vault everything behaves exactly as before, against the deployment named in
worker/wrangler.jsonc, with its credentials in .env.`;

export function parseSetupArgs(argv) {
  const opts = {
    requested: null,
    tokenName: "vault",
    assumeYes: false,
    help: false,
    out: null,
    printToken: false,
    adoptBucket: false,
    adoptWorker: false,
    vault: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--vault") {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith("--") || opts.vault !== null) throw new Error("--vault needs a name exactly once");
      opts.vault = value;
    } else if (arg === "--wrangler" || arg === "--token") {
      const requested = arg.slice(2);
      if (opts.requested && opts.requested !== requested) {
        throw new Error("--wrangler and --token are mutually exclusive");
      }
      opts.requested = requested;
    } else if (arg === "--name") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--name needs a value");
      opts.tokenName = value;
    } else if (arg === "--out") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--out needs a file path");
      opts.out = value;
    } else if (arg === "--print-token") {
      opts.printToken = true;
    } else if (arg === "--adopt-bucket") {
      opts.adoptBucket = true;
    } else if (arg === "--adopt-worker") {
      opts.adoptWorker = true;
    } else if (arg === "--yes" || arg === "-y") {
      opts.assumeYes = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`unknown option "${arg}"\n\n${SETUP_USAGE}`);
    }
  }
  return opts;
}

/**
 * Decides which credentials deploy the worker.
 *
 * The two paths write to *different Cloudflare accounts* whenever both are configured, so
 * this never picks silently in that case: an explicit --wrangler alongside a configured
 * REST token is reported as a conflict for the caller to confirm, and a half-configured
 * REST setup is an error rather than a quiet downgrade to wrangler.
 */
export function resolveAuthPath({ requested, hasToken, hasAccountId, wranglerAccount }) {
  if (requested === "token") {
    if (!hasToken || !hasAccountId) {
      throw new Error(
        `--token needs ${!hasToken ? "CLOUDFLARE_TOKEN" : "CLOUDFLARE_ACCOUNT_ID"} in .env or the environment (see .env.example)`
      );
    }
    return { path: "token", needsLogin: false, conflict: false, reason: "--token was requested" };
  }

  if (requested === "wrangler") {
    return {
      path: "wrangler",
      needsLogin: !wranglerAccount,
      conflict: hasToken,
      reason: "--wrangler was requested",
    };
  }

  if (hasToken && hasAccountId) {
    return {
      path: "token",
      needsLogin: false,
      conflict: false,
      reason: "CLOUDFLARE_TOKEN and CLOUDFLARE_ACCOUNT_ID are configured, so the REST API path is used",
    };
  }
  if (hasToken) {
    throw new Error(
      "CLOUDFLARE_TOKEN is set but CLOUDFLARE_ACCOUNT_ID is not.\n" +
        "Add the account id (dashboard → Workers & Pages → Account ID), or pass --wrangler\n" +
        "to deploy with the wrangler login instead — that may be a different account."
    );
  }
  if (wranglerAccount) {
    return {
      path: "wrangler",
      needsLogin: false,
      conflict: false,
      reason: `wrangler is logged in as ${wranglerAccount}`,
    };
  }
  return {
    path: "wrangler",
    needsLogin: true,
    conflict: false,
    reason: `nothing is configured yet — log in with \`${WRANGLER_CMD} login\`, or set CLOUDFLARE_TOKEN`,
  };
}

/**
 * What the wrangler path shows before it creates anything.
 *
 * `wrangler login` persists, so the CLI is frequently signed in to some *other* account
 * from earlier work — and a wrong answer here silently provisions a worker, a bucket and a
 * vault in a stranger's-to-you account. So the account is always named out loud, with the
 * way out printed next to it. Setup never changes the login itself: whose credentials get
 * used is the user's call, made with their own hands.
 */
export function renderAccountCheck({ account, scriptName, bucket, conflict = false }) {
  const lines = [
    "",
    THIN,
    "  wrangler will deploy to THIS Cloudflare account",
    THIN,
    `    account   ${account ?? "(not logged in)"}`,
    `    worker    ${scriptName}`,
    `    R2 bucket ${bucket}`,
    "",
  ];
  lines.push(
    account
      ? "  Wrong account? Switch it yourself, then re-run setup:"
      : "  Log in first, then re-run setup:",
    account
      ? `      ${WRANGLER_CMD} logout && ${WRANGLER_CMD} login`
      : `      ${WRANGLER_CMD} login`,
    ""
  );
  if (conflict) {
    lines.push(
      "  NOTE: CLOUDFLARE_TOKEN is configured in .env, which points at a possibly",
      "  DIFFERENT account. You asked for --wrangler, so the token is ignored.",
      ""
    );
  }
  return lines.join("\n");
}

/** Never infer the mutation target from the order of account memberships. */
export function parseWranglerAccount(stdout, selected) {
  const info = JSON.parse(stdout);
  if (!info.loggedIn) return null;
  const matches = info.accounts.filter(({ id }) => !selected || id === selected);
  if (matches.length !== 1 || !/^[a-f0-9]{32}$/.test(matches[0].id)) {
    throw new Error("select exactly one Wrangler membership by account ID");
  }
  const { name, id } = matches[0];
  return { id, label: `${info.email ? `${info.email} — ` : ""}${name} (${id})` };
}

// --- admin API ---------------------------------------------------------------
// The admin token mints and revokes access tokens. It never decrypts anything: the vault
// master key lives only on the devices.

async function adminFetch(fetchImpl, workerUrl, adminToken, pathname, init = {}) {
  return fetchImpl(`${workerUrl}${pathname}`, {
    ...init,
    headers: { authorization: `Bearer ${adminToken}`, ...(init.headers ?? {}) },
  });
}

/**
 * True when the worker's admin API accepts `adminToken`.
 *
 * A secret can never be read back, so on a redeploy the only way to know whether the
 * stored copy still matches is to try it. 401/403 is a definitive "no" (the caller then
 * rotates the secret); any other failure throws, because rotating would not fix it.
 */
export async function verifyAdminToken({ workerUrl, adminToken, fetchImpl = fetch }) {
  const res = await adminFetch(fetchImpl, workerUrl, adminToken, "/api/tokens");
  if (res.status === 200) return true;
  if (res.status === 401 || res.status === 403) return false;
  throw new Error(`admin token check failed: HTTP ${res.status} ${await res.text()}`);
}

export async function mintAccessToken({ workerUrl, adminToken, name, fetchImpl = fetch }) {
  const res = await adminFetch(fetchImpl, workerUrl, adminToken, "/api/tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (res.status !== 201) throw new Error(`mint failed: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

export async function listAccessTokens({ workerUrl, adminToken, fetchImpl = fetch }) {
  const res = await adminFetch(fetchImpl, workerUrl, adminToken, "/api/tokens");
  if (res.status !== 200) throw new Error(`list failed: HTTP ${res.status} ${await res.text()}`);
  const body = await res.json();
  if (!Array.isArray(body?.tokens)) throw new Error("list failed: response has no tokens array");
  return body.tokens;
}

export async function revokeAccessToken({ workerUrl, adminToken, id, fetchImpl = fetch }) {
  const res = await adminFetch(fetchImpl, workerUrl, adminToken, `/api/tokens/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (res.status !== 204) throw new Error(`revoke ${id} failed: HTTP ${res.status} ${await res.text()}`);
}

/**
 * Mints a token, then revokes the active ones `shouldRevoke` selects.
 *
 * The listing is taken *before* minting, so the new token can never be caught by its own
 * cleanup — and revoking happens after the replacement exists, so a failure part-way leaves
 * the user with a working token rather than none.
 */
async function mintAndRevoke({ workerUrl, adminToken, name, fetchImpl, shouldRevoke, deliver }) {
  if (typeof deliver !== "function") throw new Error("a token delivery destination is required");
  const before = await listAccessTokens({ workerUrl, adminToken, fetchImpl });
  const minted = await mintAccessToken({ workerUrl, adminToken, name, fetchImpl });
  if (!minted?.id || !minted.token) throw new Error("invalid mint response; old tokens kept");
  try {
    await deliver(minted);
  } catch (error) {
    // A replacement that could not be delivered is not a replacement.
    try {
      await revokeAccessToken({ workerUrl, adminToken, id: minted.id, fetchImpl });
    } catch {
      throw new Error(`delivery failed; old tokens kept; revoke undelivered token ${minted.id} manually: ${error.message}`);
    }
    throw new Error(`delivery failed; old tokens kept: ${error.message}`);
  }
  const revoked = [];
  for (const device of before) {
    if (device.id === minted.id || !shouldRevoke(device)) continue;
    try {
      await revokeAccessToken({ workerUrl, adminToken, id: device.id, fetchImpl });
    } catch (error) {
      throw new Error(`replacement ${minted.id} delivered; retirement incomplete after ${revoked.length} revocation(s): ${error.message}`);
    }
    revoked.push(device);
  }
  return { minted, revoked };
}

/**
 * Mints a replacement token and revokes every other active one.
 *
 * Revoking immediately is the point: rotation means the old token is no longer trusted, so
 * the devices still holding it must fail loudly rather than keep syncing until someone
 * remembers to finish the job.
 */
export async function rotateAccessToken({ workerUrl, adminToken, name = "vault", deliver, fetchImpl = fetch }) {
  return mintAndRevoke({ workerUrl, adminToken, name, deliver, fetchImpl, shouldRevoke: () => true });
}

/**
 * Mints `name`, replacing any active token that already carries that name.
 *
 * Running the mint command twice must not leave two live tokens called "vault": nothing
 * distinguishes them afterwards, so a later revoke becomes a coin flip. Re-minting a name
 * therefore means "this name should now be this token" — and because it only touches that
 * name, an unrelated named access token (for example, "phone") keeps working.
 */
export async function mintOrReplaceAccessToken({ workerUrl, adminToken, name, deliver, fetchImpl = fetch }) {
  return mintAndRevoke({
    workerUrl,
    adminToken,
    name,
    fetchImpl,
    deliver,
    shouldRevoke: (device) => device.name === name,
  });
}

/** Polls `/health` until the new deployment answers, so setup never prints a dead URL. */
export async function waitForHealth({
  workerUrl,
  fetchImpl = fetch,
  attempts = 20,
  delayMs = 3000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchImpl(`${workerUrl}/health`);
      if (res.status === 200 && (await res.json())?.ok === true) return true;
    } catch {
      // DNS or deployment propagation is not ready yet.
    }
    if (i < attempts - 1) await sleep(delayMs);
  }
  return false;
}

/**
 * The REST path's equivalent of the wrangler account check: name the account, script and
 * bucket before anything is provisioned. Only the first 8 characters of the account id are
 * shown — enough to tell two accounts apart on sight, without writing the whole identifier
 * into a terminal transcript.
 */
export function renderRestDeployCheck({
  accountId,
  scriptName,
  bucket,
  bucketOwned,
  adoptBucket = false,
  adoptWorker = false,
  retention,
  deploymentName = null,
  envFile = ".env",
  withAgent = false,
  agentWritable = false,
}) {
  return [
    "",
    THIN,
    deploymentName === null
      ? "  DEPLOY TARGET (Cloudflare REST API)"
      : `  DEPLOY TARGET (Cloudflare REST API) — SEPARATE VAULT "${deploymentName}"`,
    THIN,
    `  Account    ${String(accountId).slice(0, 8)}… (from CLOUDFLARE_ACCOUNT_ID)`,
    `  Worker     ${scriptName}`,
    `  R2 bucket  ${bucket}${bucketOwned ? " (created by this checkout)" : ""}`,
    // Which file this deployment's URL and admin credential are read from and written to.
    // With several vaults on one account it is the only thing distinguishing them on disk.
    `  Records    ${envFile}`,
    // Retention is the one deploy-time setting that decides what gets deleted, so it belongs
    // on the same screen as the bucket it deletes from.
    ...(retention
      ? [
          `  Retention  every snapshot for ${retention.GC_KEEP_DAYS} day(s) (at least the newest ` +
            `${retention.GC_KEEP_COUNT}),`,
          `             then one a day to ${retention.GC_DAILY_DAYS} day(s), then one a week`,
        ]
      : []),
    "",
    bucketOwned
      ? "  This is a redeploy onto storage this checkout provisioned."
      : adoptBucket
        ? "  --adopt-bucket: use existing storage if present; GC may delete data in it."
        : "  If that bucket already exists on this account, setup will stop rather than adopt it.",
    ...(adoptWorker ? ["  --adopt-worker: REPLACE any existing Worker's code, bindings and cron."] : []),
    // The agent is a SECOND Worker, and the only one holding the vault master key. A screen
    // that listed one Worker while the run stood up two would be asking for approval of
    // something other than what happens.
    ...(withAgent
      ? [
          "",
          "  PLUS AN AGENT WORKER  (--agent)",
          `  Named ${scriptName}-agent-<8 random chars> on a first deploy, and recorded —
  the suffix is there because this hostname fronts the master key and the account
  subdomain is public. An existing agent keeps the name it already has.`,
          "  It is handed this vault's MASTER KEY as a Worker secret — the one secret the sync",
          "  Worker never sees — and serves what it decrypts to whoever holds its MCP bearer.",
          agentWritable
            ? "  --agent-writable: a second, sync-scoped token as well. It can WRITE to this vault."
            : "  Read-only: no sync-scoped token, so nothing in it can commit.",
        ]
      : []),
    // A second vault shares nothing but the account. Said here because the failure it
    // prevents is a person pointing an existing device at it and finding an empty vault.
    ...(deploymentName !== null && !bucketOwned && !adoptBucket && !adoptWorker
      ? [
          "",
          "  A first deployment creates a NEW, EMPTY vault: its own Worker, bucket and commit log. No note, key",
          "  or device from any other deployment carries over, and nothing here touches them.",
        ]
      : []),
    "",
  ].join("\n");
}

// --- token handoff ------------------------------------------------------------

/**
 * Where a freshly minted access token may be written.
 *
 * A token is returned exactly once, so this has to be decided BEFORE minting: refusing
 * afterwards would throw away a credential that can no longer be recovered. On a terminal,
 * printing is what the user asked for. Without one — a CI job, a pipe into a log file, an
 * agent capturing stdout — a vault-wide bearer token would be written somewhere nobody
 * chose, and it authenticates read, write and history destruction for the whole vault. So
 * that case must say so explicitly, either with `--print-token` or by naming a 0600 file.
 */
export function tokenOutputPlan({ isTty, out = null, printToken = false }) {
  if (out) return { kind: "file", file: out };
  if (printToken) return { kind: "stdout" };
  if (isTty) return { kind: "stdout" };
  return {
    kind: "refuse",
    reason:
      "refusing to print a vault-wide access token to a non-terminal: it would land in a log\n" +
      "or CI transcript. Re-run with --out <file> to write it to a 0600 file, or\n" +
      "--print-token if stdout really is where you want it.",
  };
}

// Reserve a new destination before provisioning. Never follow or clobber a
// file chosen by mistake. Keep the same descriptor through delivery and flush
// the result before allowing any old credentials to be retired.
export async function withTokenOutput(output, run) {
  if (output.kind === "refuse") throw new Error(output.reason);
  if (output.kind === "stdout") {
    return run((_payload, summary) => new Promise((resolve, reject) => {
      process.stdout.write(`${summary()}\n`, (error) => error ? reject(error) : resolve());
    }));
  }
  const file = path.resolve(output.file);
  if (/^(?:\.env(?:\.|$)|DEPLOY-CREDENTIALS)/i.test(path.basename(file))) {
    throw new Error("--out must not be a deployment file");
  }
  const fd = openSync(file, "wx", 0o600);
  const sameFile = () => {
    const current = lstatSync(file, { throwIfNoEntry: false });
    const original = fstatSync(fd);
    return current?.dev === original.dev && current.ino === original.ino;
  };
  let delivered = false;
  try {
    fchmodSync(fd, 0o600);
    return await run((payload) => {
      writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
      fsyncSync(fd);
      if (!sameFile()) throw new Error("token destination changed");
      delivered = true;
      console.log(`Access token written to ${file} (mode 0600), not printed here.`);
    });
  } finally {
    try {
      if (!delivered && sameFile()) rmSync(file);
    } finally {
      closeSync(fd);
    }
  }
}

// --- final output ------------------------------------------------------------

/**
 * The last thing setup prints: everything the user must carry into Obsidian, and nothing
 * else. There is deliberately no admin-token section — that credential is managed
 * automatically in ./.env, so a person never stores, types, or rotates it by hand.
 */
export function renderSetupSummary({
  workerUrl,
  accessToken,
  tokenName = "vault",
  deploymentName = null,
  envFile = ".env",
}) {
  // Every later command has to be told which vault it is for, so the flag is carried into
  // the printed commands rather than left for the reader to remember.
  const vaultFlag = deploymentName === null ? "" : ` --vault ${deploymentName}`;
  if (!accessToken) {
    // Setup always ends holding a working admin credential (reused or rotated), so an
    // absent access token is a bug in the caller, not a state to explain to the user.
    throw new Error("renderSetupSummary needs an access token — setup always issues one");
  }
  return [
    "",
    WIDE,
    deploymentName === null
      ? "  PASTE THESE INTO OBSIDIAN"
      : `  PASTE THESE INTO OBSIDIAN — VAULT "${deploymentName}"`,
    WIDE,
    "",
    ...(deploymentName === null
      ? []
      : [
          `  This is a separate vault from your default one. Use it in a DIFFERENT Obsidian`,
          `  vault: pointing an existing device here replaces which remote it syncs with.`,
          "",
        ]),
    `  Server URL   ${workerUrl}`,
    `  Access token ${accessToken}`,
    "",
    `  (labelled "${tokenName}", shown once — re-run setup any time for a fresh one)`,
    "",
    "  Next steps",
    "    1. Build and install the plugin (the `cd ..` matters — the second command is",
    "       run from the repository root):",
    "         cd plugin && node build.mjs && cd ..",
    '         node scripts/install-plugin.mjs "/path/to/Your Vault"',
    '    2. Obsidian → Settings → Community plugins → enable "R2DO Sync".',
    '    3. In the plugin settings fill in "Server URL" and "Access token" from above,',
    '       and set "Device name" (the name is what labels conflict copies).',
    "    4. The vault master key is generated for you and a window asks you to save it.",
    '       Copy it into a password manager and press "I saved it" — sync stays disabled',
    '       until you do. Then press "Sync now".',
    '    5. For each further device: "Set up another device" here, then either show the',
    "       QR and scan it with that device's camera, or copy the setup link and paste",
    "       it there. Do this BEFORE its first sync — the payload carries the master",
    "       key, and without the key the vault is unreadable and sync stops.",
    "",
    "  The master key never leaves your devices and is not stored on the server or",
    "  in this repo. If you lose every device that has it, the backup is unreadable.",
    "",
    THIN,
    "  GOOD TO KNOW (nothing to do here)",
    THIN,
    "",
    `  A server admin secret (ADMIN_TOKEN) was saved to ./${envFile} next to the server`,
    "  URL. It lets the scripts in this repo issue and revoke access tokens — it",
    `  cannot read your notes. You will most likely never touch it: ${envFile} is`,
    "  gitignored, and if it is ever lost or wrong, re-running setup fixes it.",
    "",
    `  Lost a device:        node scripts/access-token.mjs${vaultFlag} --rotate   (revokes the rest)`,
    `  Just need the token:  node scripts/access-token.mjs${vaultFlag}            (or re-run setup)`,
    WIDE,
    "",
  ].join("\n");
}

/**
 * The one file a deploy hands its credentials over in.
 *
 * Printing half the connector settings and naming a file for the other half is a worse
 * outcome than either: the operator ends up pasting from two places, and the terminal keeps
 * the half that was printed anyway. So everything goes in one 0600 text file, and the console
 * keeps only what identifies the run.
 *
 * **Its presence is also the rotation signal — for credentials a deploy is free to replace.**
 * While this file exists the handover has not been collected, so a redeploy keeps what the
 * file names or the file starts lying. Once it is gone the next deploy issues fresh ones.
 *
 * The MCP bearer is **excluded from that rule** and rotates only on `--rotate-bearer`:
 * connector auth settings are immutable once created, so rotating it costs the operator a
 * manual removal and re-add. Tying that to the ordinary habit of tidying up a secrets file
 * would punish the habit.
 */
export function handoffPath(root = ROOT, deploymentName = null) {
  const name = deploymentName === null ? "DEPLOY-CREDENTIALS.txt" : `DEPLOY-CREDENTIALS.${deploymentName}.txt`;
  return path.join(root, name);
}

/** Whether a previous deploy's credentials are still sitting there uncollected. */
export function handoffPending(root = ROOT, deploymentName = null) {
  return existsSync(handoffPath(root, deploymentName));
}

/**
 * A short, non-secret fingerprint of a credential.
 *
 * Printed so a run can be matched to the file it wrote without the value itself reaching
 * scrollback. Eight hex characters of SHA-256 — enough to tell two deploys apart, useless for
 * recovering the credential.
 */
export function fingerprint(secret) {
  return createHash("sha256").update(secret).digest("hex").slice(0, 8);
}

/** Machine-readable fences, so a partial rewrite can keep the sections it is not replacing. */
const SECTION_OPEN = (id) => `<<< SECTION ${id} >>>`;
const SECTION_CLOSE = (id) => `<<< END ${id} >>>`;
const SECTION_RE = /<<< SECTION ([a-z-]+) >>>\n([\s\S]*?)\n<<< END \1 >>>/g;

/** The sections an existing handover file already holds, by id. */
export function readHandoffSections(file) {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  const found = {};
  for (const m of text.matchAll(SECTION_RE)) found[m[1]] = m[2];
  return found;
}

/**
 * Writes the handover file, **merging** the given sections over whatever it already holds.
 *
 * A vault-only redeploy must not delete the MCP section, and `deploy-agent.mjs` on its own must
 * not delete the vault section: both write the same file, and whichever ran last would
 * otherwise take an uncollected credential with it. Presence suppresses admin rotation, so the
 * damage is worse than losing text — the file would go on promising a credential it no longer
 * names.
 *
 * @param sections {Record<string, string>} section id -> body. Ids not given are preserved.
 */
export function writeHandoff(root, deploymentName, sections) {
  const file = handoffPath(root, deploymentName);
  const merged = { ...readHandoffSections(file), ...sections };
  // Fixed order, so the file does not reshuffle between deploys.
  const ordered = ["vault", "mcp"].filter((id) => merged[id] !== undefined);
  for (const id of Object.keys(merged)) if (!ordered.includes(id)) ordered.push(id);
  const body = [
    "=".repeat(88),
    "  DEPLOYMENT CREDENTIALS — everything you need, in one place",
    `  written ${new Date().toISOString()}`,
    "=".repeat(88),
    "",
    "Read the last section before you close this. This file is the only copy of some of",
    "these values, and it decides whether the next deploy rotates them.",
    "",
    ...ordered.flatMap((id) => [SECTION_OPEN(id), merged[id], SECTION_CLOSE(id), ""]),
    "-".repeat(88),
    "  WHAT TO DO WITH THIS FILE",
    "-".repeat(88),
    "",
    "1. Copy every value above into a password manager, or wherever you keep secrets.",
    "2. Delete this file:  rm " + path.relative(root, file),
    "",
    "It is created 0600 and gitignored, but it is still plaintext on disk, and it holds",
    "credentials to a service that decrypts your notes.",
    "",
    "While this file exists, a redeploy KEEPS the credentials named in it — otherwise the file",
    "would quietly stop being true. Once you delete it, the next deploy issues fresh ones and",
    "writes a new file.",
    "",
    "The MCP bearer is the exception: it is never rotated by a deploy, only by",
    "--rotate-bearer. Connector auth settings cannot be edited after they are created, so a",
    "new bearer means removing and re-adding the connector.",
    "",
  ].join("\n");
  // Written to a sibling and renamed: replacing in place would truncate the previous file's
  // credentials before the new ones land, and would expose them at whatever mode that file had
  // until the chmod caught up. Rename is atomic, so the file is either the old one or the new
  // one — never a half-written document whose mere presence suppresses the next rotation.
  return writeSecretFile(file, `${body}\n`);
}

/**
 * An exclusive lock for one deployment, held for the whole run.
 *
 * Two deploys of the same vault at once can each mint a permanent credential, upload, and then
 * race to write the local files — leaving the Worker using one credential while every file
 * names the other, and the live one unnameable and therefore unrevokable. Nothing about the
 * REST API serialises that, so the lock does.
 *
 * `wx` fails if the file exists rather than truncating it. A crash leaves it behind; the error
 * says exactly what to delete, which is better than a timeout heuristic that could break the
 * lock while the other run is mid-mint.
 */
export async function withDeployLock(root, deploymentName, fn) {
  const file = `${handoffPath(root, deploymentName)}.lock`;
  let handle;
  try {
    handle = openSync(file, "wx");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(
      `another deploy of ${deploymentName ?? "production"} is running (or crashed).\n` +
        `Wait for it, or if nothing is running delete ${path.relative(root, file)} and retry.\n` +
        "Two at once can each mint a permanent vault credential and then lose track of which\n" +
        "one the Worker actually took. Nothing was changed."
    );
  }
  try {
    writeFileSync(handle, `pid ${process.pid} started ${new Date().toISOString()}\n`);
    return await fn();
  } finally {
    closeSync(handle);
    rmSync(file, { force: true });
  }
}

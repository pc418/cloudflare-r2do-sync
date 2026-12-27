#!/usr/bin/env node
// Deploys the AGENT Worker (remote MCP server) via the Cloudflare REST API.
//
// Separate from deploy.mjs on purpose: this is a different script, with different secrets and
// a different blast radius. It holds the vault MASTER KEY, which the sync Worker never sees.
//
//   node scripts/deploy-agent.mjs --vault obsidian-agent-dummy
//   node scripts/deploy-agent.mjs --vault obsidian-agent-dummy --writable
//
// NEVER wrangler: the local wrangler login belongs to a different Cloudflare account. Account
// credentials come from .env; the target vault's identity comes from .env.<vault> alone.
//
// The agent's own identity lives in .env.agent.<vault>: its URL, its MCP bearer, and the ids
// of the access tokens it was issued (never the tokens themselves — those go to the Worker as
// secrets and are not recoverable afterwards, by design).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  cloudflareFailure,
  fingerprint,
  handoffPath,
  loadEnvFile,
  listAccessTokens,
  normalizeWorkerUrl,
  localBin,
  lookupSubdomain,
  upsertEnvFile,
  waitForHealth,
  withDeployLock,
  writeHandoff,
} from "./setup-lib.mjs";
import { parseMasterKey, openEncryptedManifest } from "./restore.mjs";
import { deploymentOwnership, loadWorkerDeployConfig, parseDeploymentName } from "./worker-config.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_DIR = path.join(ROOT, "agent");

/** The deployment name production answers to here. It has no vault name of its own. */
export const LIVE = "live";

/** Production's Worker host is the only name it has; the agent's is derived from it. */
export function liveScriptBase(workerUrl) {
  const host = String(workerUrl ?? "").replace(/^https?:\/\//, "").split(".")[0];
  if (host === "") throw new Error(".env WORKER_URL is missing or unparseable");
  return host;
}

/** Lowercase RFC-4648 base32. 5 bytes → exactly 8 characters, all legal in a Worker name. */
const B32 = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * A default agent script name that cannot be guessed from the vault's.
 *
 * The account subdomain is effectively public — every setup link and the sync URL itself name
 * it — so a fixed `<vault>-agent` is one guess away for anyone who has seen a sync URL, and
 * this is the endpoint fronting the vault master key. workers.dev sits behind a wildcard
 * certificate, so script names do not leak through Certificate Transparency either; the
 * hostname really is the only thing to guess.
 *
 * The **prefix stays** deliberately. Obscurity does nothing against an adversary who can
 * enumerate the account's Workers, because that adversary already owns the account — so the
 * readable prefix costs nothing against the real threat, while "which Worker holds a master
 * key" stays answerable at a glance in the dashboard.
 *
 * This is a layer on top of `MCP_BEARER`, never a replacement for it. The sync Worker keeps a
 * guessable name on purpose: it holds no key and fronts its own auth.
 */
export function randomAgentScriptName(vault, randomBytesImpl = randomBytes) {
  const bytes = randomBytesImpl(5);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return `${vault.slice(0, 48)}-agent-${out}`;
}

const USAGE = `usage: node scripts/deploy-agent.mjs --vault <name> [--writable] [--rotate-bearer]

  --vault <name>     the vault this agent reads, deployed with setup.mjs --vault <name>
  --writable         also mint a sync-scoped token, enabling append/edit/write
  --rotate-bearer    issue a new MCP bearer even if one is already recorded
                     (the connector must then be removed and re-added)
  --rotate-tokens    issue a new vault access token pair and revoke the one it replaces
                     (invisible to any client; nothing needs reconfiguring)
  --live             deploy against the PRODUCTION vault in .env, not a named one.
                     Requires --deny: this is the gate that put the production master key
                     into a Worker secret, and the precondition was always that
                     credential-bearing folders are out of the agent's reach.
  --deny <globs>     paths this agent has no permission on, comma or newline separated
                     (e.g. --deny "Private/**, Keys/**"). Recorded and kept across
                     redeploys; pass --deny "" to clear it. Denial beats the vault's
                     own policy and cannot be widened from inside the vault.
  --name <script>    agent Worker name
                     (default: <vault>-agent-<8 random chars>, generated once and recorded
                      in .env.agent.<vault>; an existing deployment keeps its name)

The agent is a SEPARATE Worker holding the vault master key. Deploying it against a vault
whose own credentials are not in .env.<vault> is refused.`;

export function parseArgs(argv) {
  const opts = { vault: null, live: false, writable: false, rotateBearer: false, rotateTokens: false, name: null, deny: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      return value;
    };
    if ((arg === "--vault" && opts.vault !== null) || (arg === "--name" && opts.name !== null)) throw new Error(`pass ${arg} once`);
    if (arg === "--vault") opts.vault = next();
    else if (arg === "--name") opts.name = next();
    else if (arg === "--writable") opts.writable = true;
    else if (arg === "--live") opts.live = true;
    else if (arg === "--rotate-bearer") opts.rotateBearer = true;
    else if (arg === "--rotate-tokens") opts.rotateTokens = true;
    // Not `next()`: an empty value is meaningful here — `--deny ""` is how a deny list is
    // cleared, and refusing it would make the setting one-way. Everything else `next()`
    // refuses is still refused, because `--deny --writable` would otherwise swallow the flag
    // AND store a glob matching nothing: a read-only agent that denies nothing, reported as
    // one valid rule.
    else if (arg === "--deny") {
      const value = argv[++i];
      if (value === undefined || (value !== "" && value.startsWith("--"))) {
        throw new Error(`--deny needs a glob list, or "" to clear`);
      }
      opts.deny = value;
    }
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else throw new Error(`unknown option "${arg}"\n\n${USAGE}`);
  }
  if (opts.live) {
    if (opts.vault !== null) throw new Error("--live and --vault name different deployments; pass one");
    opts.vault = LIVE;
  }
  if (opts.vault === null) throw new Error(`--vault is required\n\n${USAGE}`);
  return opts;
}

const log = (m) => {
  console.log(m);
};

/**
 * The connector setup text, in one place because two callers print it: this script run on its
 * own, and `deploy.mjs --agent`, which deploys the vault and its agent in one pass.
 *
 * The bearer itself is deliberately NOT interpolated. It is a credential to the process
 * holding the master key, and printing it would put it in terminal scrollback and in any
 * transcript of the deploy; the file it lives in is named instead.
 */
/**
 * The MCP connector section of the handover file — the bearer included.
 *
 * This is the half that used to be withheld. Naming the env file and leaving the operator to
 * dig the value out bought nothing: the value still ends up on a clipboard and in a settings
 * form, and splitting it across two places only made the setup longer to get right. Keeping it
 * out of *scrollback* is the property worth having, and a 0600 file the operator is told to
 * delete keeps that while still being one place.
 */
export function mcpHandoffSection({ url, bearer, writable, vaultUrl }) {
  return [
    "-".repeat(88),
    "  MCP CONNECTOR",
    "-".repeat(88),
    "",
    `  URL       ${url}/mcp`,
    "",
    "  Two ways in, both ending at the same token. Use whichever your client offers.",
    "",
    "  1. SIGN IN  (ChatGPT, Claude web and desktop, MCP Inspector)",
    "",
    "     Add the URL and choose OAuth or \"sign in\". A browser page titled",
    "     \"Authorize this connector\" opens and asks for one thing — this:",
    "",
    `       ${bearer}`,
    "",
    "     There is no account and no password. That token IS the sign-in.",
    "",
    "  2. REQUEST HEADER  (Claude Code, Codex, anything scriptable)",
    "",
    `       Header name   Authorization`,
    `       Header value  Bearer ${bearer}`,
    "",
    "     Sent verbatim: the word Bearer and the space are part of the value.",
    "",
    `  tools     ${writable ? "search, recent, read, list, append, edit, move, delete" : "search, recent, read, list (read-only)"}`,
    writable
      ? "            append adds (creating a missing note); nothing overwrites blind. delete and move\n            ask no confirmation; your undo is snapshot history within the retention window."
      : "",
    "",
    "  Sized for ONE NOTE AT A TIME: append to a log, save a conversation, revise or replace a",
    "  single note, look something up. Each call absorbs the vault head, applies one change and",
    "  commits — which is what makes it safe from a phone, and the wrong shape for bulk work.",
    "  For a rename sweep, a reformat across a folder, anything touching many files: point",
    "  Claude Code or Codex at the vault FOLDER ON DISK instead. One pass, one diff to review,",
    "  one snapshot — rather than one commit per file and a mass-change prompt on your devices.",
    "",
    "  Four things that each cost an hour if missed:",
    "   1. The URL must end in /mcp, never /sse — Anthropic reads /sse as the legacy transport.",
    "   2. Register this workers.dev URL exactly. A redirect to another host drops the header,",
    "      and sign-in discovery starts from whatever host you typed.",
    "   3. The header value is sent verbatim — it must include \"Bearer \".",
    "   4. Connector auth settings are immutable once created, so this bearer is never",
    "      rotated by a deploy. Only --rotate-bearer changes it, and then the connector has",
    "      to be removed and re-added — that one token is both ways in.",
    "",
    `  Check it   curl ${url}/health          -> {"ok":true}`,
    `             An unauthenticated GET ${url}/mcp answers 401, not 405.`,
    "",
    "  This Worker holds the vault MASTER KEY and decrypts notes to answer, so whatever it",
    `  reads reaches your model provider as plaintext. The sync Worker at ${vaultUrl}`,
    "  cannot read your notes; this one can. Deleting this script ends that.",
    "",
    "  Teach it your vault: put a note called AGENTS.md at the vault root and it is served as",
    "  context at the start of every conversation. It is advice to the model, not configuration.",
    "",
  ].filter((line) => line !== null).join("\n");
}

export function mcpSetupInstructions({ url, agentEnvName, writable, handoffFile, bearerPrint }) {
  return `
agent live at ${url}
tools: ${writable ? "search, recent, read, list, append, edit, move, delete" : "search, recent, read, list (read-only)"}
bearer fingerprint ${bearerPrint} (a hash — the value itself is in the file below)
token ids and script name recorded in ${agentEnvName} (gitignored)

  CONNECTOR SETTINGS, INCLUDING THE BEARER:  ${handoffFile}

That file holds everything a client needs, in one place, created 0600 and gitignored. The same
token signs you in through the browser and works as a request header. Store the values
somewhere safe and delete it. The bearer survives every redeploy — only --rotate-bearer changes
it, and that means re-adding the connector.
`;
}

/**
 * The zone the agent renders dates in, and resolves "1 August" and "last tuesday" against.
 *
 * Read from THIS machine when the vault does not name one, because the Worker runs in a colo
 * that has no idea where the vault lives — and the owner deploying is standing in the right
 * timezone by definition.
 *
 * A zone NAME, never an offset: `Intl` then applies the right offset per instant, so DST is
 * automatic and nothing in the agent knows a transition rule. An unknown name is refused here,
 * while a human is watching — the agent itself falls back to UTC rather than failing to start.
 */
/** Same parse the agent applies, so a value accepted here is one it will accept there. */
export function parseDenyGlobs(value) {
  return value
    .replace(/,/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * The deny list this deploy will carry: the one passed, or the one already recorded.
 *
 * Kept across redeploys the way the bearer is — a list that silently emptied itself on the next
 * deploy would be worse than never having had one — so only an explicit `--deny ""` clears it.
 *
 * **Validated before trimming, and fail-closed.** `--deny "$UNSET_VAR"` arrives as whitespace,
 * which trims to the empty string and would otherwise be indistinguishable from a deliberate
 * clear: the operator believes the agent is denying something and it is denying nothing. Only
 * the exact empty string is a clear; anything else that lists no globs throws.
 *
 * `undefined` is the library caller (`deploy.mjs --agent`), which passes no deny option at all
 * and must mean "whatever is recorded", not a crash.
 */
export function resolveDeny(passed, recorded) {
  const explicit = passed ?? null;
  const raw = explicit === null ? (recorded ?? "") : explicit;
  const globs = parseDenyGlobs(raw);
  if (globs.length === 0 && raw !== "") {
    throw new Error(
      `--deny ${JSON.stringify(raw)} lists no paths. Quote the globs, or pass --deny "" to clear.`
    );
  }
  // Normalised, so what is uploaded, recorded and re-read next time are one canonical form.
  return globs.join(", ");
}

export function resolveDeployZone(named, machine = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const zone = (named ?? "").trim() || machine || "UTC";
  const advice =
    'Use an IANA "Region/City" name such as "America/Los_Angeles" or "Asia/Tokyo".\n' +
    "A fixed offset cannot follow a DST transition; a zone name applies the right one per date.";
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    throw new Error(`AGENT_TZ "${zone}" is not a timezone name this machine knows.\n${advice}`);
  }
  // ICU accepts the old abbreviations and resolves them somewhere surprising: "EST" is
  // America/PANAMA, which never observes DST, so a vault set to it would silently be an hour
  // out for eight months of the year. Refuse them rather than resolve them quietly.
  if (zone !== "UTC" && !zone.includes("/")) {
    const resolved = new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
    throw new Error(
      `AGENT_TZ "${zone}" is an abbreviation, not a zone — this machine reads it as "${resolved}".\n${advice}`
    );
  }
  return zone;
}

/**
 * The token ids a successful redeploy should retire: the pair this agent was using before.
 *
 * Filters out anything this run just minted, which is what makes a *first* deploy (no recorded
 * ids) and a re-run that somehow re-recorded the same id both no-ops rather than a deployment
 * that revokes its own live credentials. A read-only redeploy over a writable one retires the
 * write token too — that is the capability actually being withdrawn.
 */
export function supersededTokenIds(agentEnv, minted, opts = {}) {
  const replaced = opts.minted === true;
  const ids = [];
  // A kept token is not superseded — nothing replaced it, and revoking it would take the
  // running agent's own credential away.
  if (replaced) ids.push(agentEnv.READ_TOKEN_ID, agentEnv.WRITE_TOKEN_ID);
  // A read-only redeploy retires the write token whether or not anything was minted: that
  // capability is being withdrawn, and the secret has already been deleted from the Worker.
  else if (opts.writable === false) ids.push(agentEnv.WRITE_TOKEN_ID);
  return ids.filter((id) => id && !minted.includes(id));
}

/**
 * Every token id this run must retire: the pair it superseded plus any a previous run deferred
 * (`PENDING_REVOKE_TOKEN_IDS`), never one of the ids now live.
 *
 * Deferral exists because a run whose /health failed must revoke nothing, yet it has already
 * recorded the new ids in place of the old ones. Without carrying the old ids forward, the next
 * healthy run would find nothing superseded and leave permanent full-vault credentials live.
 */
export function retirementPlan(agentEnv, minted, opts = {}) {
  const pending = (agentEnv.PENDING_REVOKE_TOKEN_IDS ?? "").split(",").filter((id) => id !== "");
  const active = new Set((opts.activeIds ?? []).filter((id) => id));
  const ids = [...supersededTokenIds(agentEnv, minted, opts), ...pending];
  return [...new Set(ids)].filter((id) => !active.has(id));
}

/**
 * Reads a Cloudflare answer about a Worker that may not exist yet. Only a 200 is an answer and
 * only a 404 is absence; anything else (a token without access answers 403, a bad moment 5xx)
 * throws, because both callers act on "absent": one mints permanent full-vault credentials, the
 * other uploads over a name. Treating a refusal as absence did exactly that with a scoped token
 * that could not read the Worker.
 */
export function workerLookup(step, res) {
  if (res.status === 200) return { exists: true, result: res.body?.result };
  if (res.status === 404) return { exists: false, result: undefined };
  throw cloudflareFailure(step, res);
}

/**
 * Validates the deployment and script names at the option boundary, before either names a file
 * (`.env.agent.<vault>`, `.env.<vault>`, the master-key file, the handover file and its lock) or
 * a REST path, and before anything is minted or revoked.
 *
 * Both go through `parseDeploymentName`, so they get the same shape rule and the same refusals
 * a vault deploy does (the default deployment's own names, the unrelated bucket, the sandbox
 * marker). `live` is the one name that rule does not cover: it is the production sentinel, and
 * it is accepted only from `--live`. A `--vault live` — or a named vault called "live" arriving
 * from `deploy.mjs --agent` — would otherwise be read as production.
 */
export function agentTarget({ vault, live = false, name = null }, base = loadWorkerDeployConfig()) {
  let target;
  if (live === true) {
    if (vault !== LIVE) throw new Error("--live and --vault name different deployments; pass one");
    target = LIVE;
  } else {
    target = notLive(parseDeploymentName(vault, base), "--vault");
  }
  const script = name === null || name === undefined ? null : notLive(parseDeploymentName(name, base), "--name");
  return { vault: target, name: script };
}

/**
 * Judged on the value `parseDeploymentName` returned — trimmed, so `" live "` or `"live\n"`
 * arrives here as `live` — and case-folded in case that rule ever loosens. Only `--live` may
 * name production; anywhere else the word would quietly select production's `.env`.
 */
function notLive(normalised, option) {
  if (normalised.toLowerCase() === LIVE) {
    throw new Error(`${option} "${normalised}" names the production deployment; pass --live to mean it`);
  }
  return normalised;
}

// Both token labels and manifest device names are limited to 64 characters.
export function agentLabels(script) {
  const label = script.length <= 56 ? script : `${script.slice(0, 47)}-${fingerprint(script)}`;
  return { device: `agent (${label})`, read: `${label}-read`, write: `${label}-write` };
}

export function agentKeyFile(root, vault) {
  const dir = path.join(root, "testvault");
  const full = path.join(dir, "keys", `${vault}.txt`);
  if (existsSync(full)) return full;
  // Legacy names were not unique. This is a candidate, never proof; every key
  // must authenticate an encrypted snapshot from this vault before upload.
  const legacy = path.join(dir, `${vault.replace(/^obsidian-/, "")}-master-key.txt`);
  return existsSync(legacy) ? legacy : full;
}

// Reusing the deployed tokens means we don't possess a read token. Use the
// account's R2 read access and the mirror only as a locator for a key check,
// never to select a commit base or to decide what can be collected.
export async function verifyAgentKey(cf, bucket, masterKey) {
  const master = parseMasterKey(masterKey);
  const get = async (key) => {
    const res = await cf(`/r2/buckets/${encodeURIComponent(bucket)}/objects/${key}`);
    if (res.status !== 200) throw new Error(`cannot verify master key against vault snapshot: HTTP ${res.status}`);
    return res.body;
  };
  const head = (await get("head.json"))?.head;
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(head)) throw new Error("need an encrypted vault snapshot before deploying the agent");
  await openEncryptedManifest(master, await get(`manifests/${head}.json`), head);
}

export function agentConfigDir(requested, recorded, bindings) {
  const binding = bindings.find((item) => item.name === "VAULT_CONFIG_DIR");
  // Upload precedes local publication. If that write failed, the installed
  // binding is newer than the record and must survive an ordinary retry.
  const dir = requested ?? (binding ? binding.text : recorded ?? ".obsidian");
  if (typeof dir !== "string" || !dir || dir !== dir.trim() || /[\/\\\r\n]/.test(dir) || dir === "." || dir === "..") {
    throw new Error("VAULT_CONFIG_DIR must name a single non-empty folder");
  }
  return dir;
}

export function agentIdentity({ agentEnv, vaultEnv, vault, scriptName, syncScript, accountId, subdomain }) {
  if (!subdomain || scriptName === syncScript) throw new Error("expected a separate agent on this account");
  const workerUrl = normalizeWorkerUrl(vaultEnv.WORKER_URL);
  const sync = deploymentOwnership(vaultEnv, accountId, syncScript, subdomain);
  if (!sync.owned || workerUrl !== `https://${syncScript}.${subdomain}.workers.dev`) {
    throw new Error("sync Worker does not match this vault and account");
  }
  const url = `https://${scriptName}.${subdomain}.workers.dev`;
  if ((agentEnv.AGENT_ACCOUNT_ID && agentEnv.AGENT_ACCOUNT_ID !== accountId) ||
      (agentEnv.AGENT_SCRIPT && agentEnv.AGENT_SCRIPT !== scriptName) ||
      (agentEnv.VAULT_NAME && agentEnv.VAULT_NAME !== vault) ||
      (agentEnv.AGENT_URL && normalizeWorkerUrl(agentEnv.AGENT_URL) !== url)) {
    throw new Error("agent deployment belongs to another Worker, vault or account; migration is not a redeploy");
  }
  return url;
}

// A secret name alone survives an external access-token rotation. Check that
// the corresponding active vault token still grants precisely its intended role.
export function usableTokens(active, readId, writeId, writable) {
  const grants = (id, scope) => active.some((token) => token.id === id &&
    token.scopes?.length === 1 && token.scopes[0] === scope &&
    (token.expiresAt == null || Date.parse(token.expiresAt) > Date.now()));
  return grants(readId, "read") && (!writable || grants(writeId, "sync"));
}

// /health is anonymous and does not touch the vault. Check a real read without
// logging any part of the response (even errors can contain private paths).
async function checkConnector(url, bearer) {
  const res = await fetch(`${url}/mcp`, {
    method: "POST", redirect: "error",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list", arguments: { max_results: 1 } } }),
  });
  const reply = res.ok ? await res.json() : null;
  if (!reply?.result?.content?.length || reply.result.isError) {
    throw new Error("agent vault read failed; retry after propagation, then check credentials or use --rotate-tokens");
  }
}

export async function deployAgent(opts) {
  const target = agentTarget(opts);
  const deploymentName = opts.live ? null : target.vault;
  return withDeployLock(ROOT, deploymentName, async () => {
    const result = await deployAgentLocked(opts);
    const handoffFile = writeHandoff(ROOT, deploymentName, { mcp: result.handoff });
    log(mcpSetupInstructions({ ...result, handoffFile: path.relative(ROOT, handoffFile) }));
    return result;
  });
}

// The combined path holds the same lock while writing both sections.
export async function deployAgentLocked(opts) {
  const { vault, name } = agentTarget(opts);

  // Read before the name is chosen: the name is generated once and then persisted, the way
  // MCP_BEARER is, so every redeploy lands on the same script rather than scattering a new
  // random Worker across the account each time.
  const agentEnvName = `.env.agent.${vault}`;
  const agentEnv = existsSync(path.join(ROOT, agentEnvName)) ? loadEnvFile(ROOT, agentEnvName) : {};

  // Order matters. An explicit --name wins; then the recorded name; then, for a deployment
  // made before names were randomised, the legacy `<vault>-agent` implied by a recorded URL —
  // without that fallback a redeploy of an existing agent would generate a fresh name and
  // stand up a SECOND Worker beside the live one, leaving the old one running with the key.
  // Only a genuinely new deployment gets a random suffix.
  const scriptName =
    name ??
    agentEnv.AGENT_SCRIPT ??
    (agentEnv.AGENT_URL
      ? `${vault}-agent`
      : randomAgentScriptName(vault === LIVE ? liveScriptBase(loadEnvFile(ROOT).WORKER_URL) : vault));

  // --- credentials -----------------------------------------------------------
  const base = loadEnvFile(ROOT);
  // Production keeps its identity in `.env`, with no vault name anywhere — which is why
  // `deploy.mjs --agent` refuses it and why this needs its own door rather than a `.env.<name>`
  // faked to look like a named vault. A duplicated ADMIN_TOKEN in a second file is how a later
  // `deploy.mjs --vault obsidian-log-sync` would fork production into a second deployment.
  const live = vault === LIVE;
  const vaultEnvPath = path.join(ROOT, live ? ".env" : `.env.${vault}`);
  if (!existsSync(vaultEnvPath)) {
    throw new Error(
      live
        ? "no .env — production's identity lives there"
        : `no .env.${vault} — stand the vault up first with:\n  node scripts/setup.mjs --token --vault ${vault}`
    );
  }
  const vaultEnv = live ? base : loadEnvFile(ROOT, `.env.${vault}`);
  const TOKEN = process.env.CLOUDFLARE_TOKEN ?? vaultEnv.CLOUDFLARE_TOKEN ?? base.CLOUDFLARE_TOKEN;
  const ACCOUNT_ID =
    process.env.CLOUDFLARE_ACCOUNT_ID ?? vaultEnv.CLOUDFLARE_ACCOUNT_ID ?? base.CLOUDFLARE_ACCOUNT_ID;
  const SYNC_URL = normalizeWorkerUrl(vaultEnv.WORKER_URL);
  const ADMIN_TOKEN = vaultEnv.ADMIN_TOKEN;
  if (!TOKEN || !ACCOUNT_ID) throw new Error("CLOUDFLARE_TOKEN and CLOUDFLARE_ACCOUNT_ID are required");
  if (!SYNC_URL || !ADMIN_TOKEN) throw new Error(`.env.${vault} must hold WORKER_URL and ADMIN_TOKEN`);

  // The master key is the whole vault. It is never generated here and never written here:
  // it is read from the file the vault's own setup produced, and handed straight to the
  // Worker as a secret.
  const syncConfig = loadWorkerDeployConfig();
  const syncScript = live ? syncConfig.scriptName : vault;
  const bucket = live ? syncConfig.bucket : vault;
  deploymentOwnership(vaultEnv, ACCOUNT_ID, syncScript);
  if (vaultEnv.VAULT_BUCKET_OWNED && vaultEnv.VAULT_BUCKET_OWNED !== `${ACCOUNT_ID}:${bucket}`) {
    throw new Error("vault bucket does not match this deployment");
  }
  if (parseDeploymentName(scriptName, syncConfig) !== scriptName) throw new Error("invalid recorded agent name");
  const labels = agentLabels(scriptName);
  const keyFile = live ? null : agentKeyFile(ROOT, vault);
  const fromEnv = process.env.VAULT_MASTER_KEY !== undefined && process.env.VAULT_MASTER_KEY !== "";
  // Production's key is the backup recorded in `.env`; a named vault's is the file its own
  // setup produced. Neither is ever generated or written here.
  const keySource = fromEnv
    ? "VAULT_MASTER_KEY"
    : live
      ? ".env BACKUP_MASTER"
      : path.relative(ROOT, keyFile);
  const masterKey = (
    fromEnv ? process.env.VAULT_MASTER_KEY :
    (live ? (base.BACKUP_MASTER ?? "") : existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "")
  ).trim();
  if (masterKey === "") {
    throw new Error(
      live
        ? "no master key. Put it in VAULT_MASTER_KEY, or in .env as BACKUP_MASTER."
        : `no master key. Put it in VAULT_MASTER_KEY, or at ${path.relative(ROOT, keyFile)}.\n` +
          "Without it the agent can reach the vault but not read a single note."
    );
  }

  // Refused here rather than at the colo: a typo is a five-second fix while somebody is
  // watching, and an invisible silent fallback to UTC is a wrong date on every row for months.
  const timezone = resolveDeployZone(process.env.AGENT_TZ ?? vaultEnv.AGENT_TZ);

  const deny = resolveDeny(opts.deny, agentEnv.AGENT_DENY);
  // Enforced, not merely documented. This deployment puts the production master key into a
  // Worker secret; the standing precondition was that credential-bearing folders are out of
  // the agent's reach first, and a rule nothing checks is a rule that gets skipped once.
  if (live && deny === "") {
    throw new Error(
      "--live requires --deny. This puts the production master key into a Worker secret, and\n" +
        "the agent then decrypts whatever it reads. Name the folders it must not touch, e.g.\n" +
        `  node scripts/deploy-agent.mjs --live --deny "Some Folder/**"\n` +
        "Note this limits what the AGENT may decrypt; those bytes stay in existing snapshots."
    );
  }

  const API = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(ACCOUNT_ID)}`;
  // Every REST path component that came from a file or an option, encoded on its own.
  const SCRIPT = encodeURIComponent(scriptName);
  const cf = async (pathname, init = {}) => {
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
  };
  // Status and `errors[]` only — never the raw response: see `cloudflareFailure`.
  const fail = (step, detail) => {
    throw cloudflareFailure(step, detail);
  };

  const subdomain = await lookupSubdomain(cf);
  const url = agentIdentity({ agentEnv, vaultEnv, vault, scriptName, syncScript, accountId: ACCOUNT_ID, subdomain });
  log(`agent "${scriptName}" for vault "${vault}" (${SYNC_URL})`);
  // Which key, not the key. The wrong vault's key produces an agent that authenticates
  // perfectly and then decrypts nothing — a failure found much later, and confusing when it
  // arrives. Naming the source makes it checkable here, for free.
  log(`master key from ${keySource} (uploaded as a Worker secret; never printed)`);
  log(deny === "" ? "deny list: none — this agent may reach every path the vault syncs" : `deny list: ${parseDenyGlobs(deny).length} glob(s)`);
  log(`timezone ${timezone}${process.env.AGENT_TZ ?? vaultEnv.AGENT_TZ ? "" : " (read from this machine)"}`);

  const settings = () => cf(`/workers/scripts/${SCRIPT}/settings`);
  const existing = workerLookup("read the Worker's settings", await settings());
  if (existing.exists && !agentEnv.AGENT_URL) throw new Error(`Worker "${scriptName}" already exists; pick another --name`);
  if (existing.exists && !Array.isArray(existing.result?.bindings)) throw new Error("missing agent bindings");
  if (existing.exists && agentEnv.UNCERTAIN_UPLOAD &&
      !existing.result.bindings.some((item) => item.name === "DEPLOY_ID" && item.text === agentEnv.UNCERTAIN_UPLOAD) &&
      !agentEnv.PREVIOUS_AGENT_URL) throw new Error("cannot verify ownership after an uncertain first upload");
  const configDir = agentConfigDir(process.env.VAULT_CONFIG_DIR, agentEnv.VAULT_CONFIG_DIR, existing.result?.bindings ?? []);
  const sync = workerLookup("read vault bindings", await cf(`/workers/scripts/${encodeURIComponent(syncScript)}/settings`));
  if (!sync.result?.bindings?.some((item) => item.type === "r2_bucket" && item.name === "VAULT" && item.bucket_name === bucket)) {
    throw new Error("sync Worker is not bound to the recorded vault bucket");
  }
  await verifyAgentKey(cf, bucket, masterKey);

  // Pre-upload failures roll back. Once installed, keep the new credentials and
  // defer retirement of the old ones until routing, settings and health agree.
  const activeTokens = () => listAccessTokens({ workerUrl: SYNC_URL, adminToken: ADMIN_TOKEN });
  const minted = [];
  const tokenIdOf = (token) => token.tokenId ?? token.id ?? "";

  const revoke = async (id) => {
    const res = await fetch(`${SYNC_URL}/api/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
      redirect: "error",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    // 404 is success by any definition that matters: the credential is not live.
    return res.status === 204 || res.status === 200 || res.status === 404;
  };

  const mint = async (name, scopes) => {
    const res = await fetch(`${SYNC_URL}/api/tokens`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ name, scopes }),
    });
    if (res.status !== 201) throw new Error(`minting "${name}" failed: HTTP ${res.status}`);
    const token = await res.json();
    minted.push(tokenIdOf(token));
    if (!tokenIdOf(token) || !(token.accessToken ?? token.token)) throw new Error("invalid mint response");
    return token;
  };

  // A timeout during PUT does not mean the Worker rejected those secrets.
  const deployId = randomBytes(16).toString("hex");
  let uncertain = false;
  let uploadError;
  let readToken;
  let writeToken = null;
  let bearer;
  try {
    // Keep only when the Worker has the secrets AND the vault accepts the ids.
    const live = workerLookup("list the Worker's secrets", await cf(`/workers/scripts/${SCRIPT}/secrets`));
    if (live.exists && !Array.isArray(live.result)) throw new Error("invalid Worker secret list");
    const present = new Set((live.result ?? []).map((secret) => secret.name));
    const needsWrite = opts.writable && !present.has("SYNC_WRITE_TOKEN");
    if (live.exists !== existing.exists) throw new Error("Worker changed during preflight; retry");
    const active = await activeTokens();
    const mintTokens = opts.rotateTokens === true || !present.has("SYNC_TOKEN") || needsWrite ||
      Boolean(agentEnv.UNCERTAIN_UPLOAD) || !usableTokens(active, agentEnv.READ_TOKEN_ID, agentEnv.WRITE_TOKEN_ID, opts.writable);
    if (mintTokens) {
      log(
        opts.rotateTokens
          ? "minting a new vault token pair (--rotate-tokens); the old pair is revoked once this deploy is healthy"
          : needsWrite && present.has("SYNC_TOKEN")
            ? "this deployment is becoming writable — minting the vault token pair"
            : "minting the vault access tokens for this deployment"
      );
      readToken = await mint(labels.read, ["read"]);
      if (opts.writable) {
        // A SECOND token, not a widened one: read and write stay independently revocable, so a
        // capture credential can be withdrawn without blinding the agent.
        writeToken = await mint(labels.write, ["sync"]);
      }
    } else {
      log("vault access tokens: unchanged (--rotate-tokens issues a new pair)");
    }

    // **Only when asked.** Deliberately NOT governed by the handover file, unlike the admin
    // token: connector auth settings are immutable once created, so a rotated bearer means the
    // operator removing and re-adding the connector by hand. A deploy that did that on its own
    // would punish the ordinary habit of storing the credentials and deleting the file.
    // A first deploy, or one whose env file was lost, has nothing to reuse — that is issuance,
    // not rotation.
    const issuing = !agentEnv.MCP_BEARER;
    const rotate = opts.rotateBearer === true || issuing;
    bearer = rotate ? randomBytes(32).toString("hex") : agentEnv.MCP_BEARER;
    log(
      issuing
        ? "MCP bearer: issued (none was recorded for this deployment)"
        : rotate
          ? "MCP bearer: ROTATED on request — remove and re-add the connector with the new value"
          : "MCP bearer: unchanged (--rotate-bearer is the only thing that changes it)"
    );

    // --- bundle ------------------------------------------------------------------
    log("bundling agent...");
    // esbuild's JS API through its resolved module path, never the `.bin` shim: that shim is a
    // `.cmd` on Windows and unspawnable without a shell. Same rule the sync deploy follows.
    const esbuild = await import(pathToFileURL(localBin(AGENT_DIR, "esbuild/lib/main.js")).href);
    const bundle = await esbuild.build({
      entryPoints: [path.join(AGENT_DIR, "src/index.ts")],
      bundle: true,
      format: "esm",
      target: "es2022",
      platform: "neutral",
      minify: true,
      write: false,
      conditions: ["workerd", "worker", "browser"],
      // Runtime-provided, never bundled: `cloudflare:workers` is where the DurableObject base
      // class comes from and it exists only inside workerd.
      external: ["cloudflare:*"],
    });
    const bundled = bundle.outputFiles[0].text;
    log(`bundle: ${(Buffer.byteLength(bundled) / 1024).toFixed(1)} KiB`);

    // --- upload -------------------------------------------------------------------
    const metadataBase = {
      main_module: "worker.js",
      compatibility_date: "2026-08-03",
      compatibility_flags: ["nodejs_compat"],
      observability: { enabled: true, head_sampling_rate: 0.01 },
      bindings: [
        { type: "durable_object_namespace", name: "AGENT", class_name: "AgentState" },
        { type: "secret_text", name: "VAULT_MASTER_KEY", text: masterKey },
        { type: "secret_text", name: "SYNC_URL", text: SYNC_URL },
        // Omitted when this run did not mint: a deployment never deletes a secret, so leaving
        // it out is how the existing token is kept — the deploy has no copy of its value and
        // deliberately never had one.
        ...(readToken === undefined
          ? []
          : [{ type: "secret_text", name: "SYNC_TOKEN", text: readToken.accessToken ?? readToken.token }]),
        { type: "secret_text", name: "MCP_BEARER", text: bearer },
        { type: "plain_text", name: "DEPLOY_ID", text: deployId },
        { type: "plain_text", name: "AGENT_DEVICE", text: labels.device },
        // Every date the agent renders, and every day boundary a range resolves to.
        { type: "plain_text", name: "AGENT_TZ", text: timezone },
        // plain_text, not a secret: this is policy, and it must stay readable at exactly the
        // moment somebody is auditing what the agent can reach.
        ...(deny === "" ? [] : [{ type: "plain_text", name: "AGENT_DENY", text: deny }]),
        // What the hard-skip set is computed from. A vault with a renamed Obsidian config folder
        // must say so, or its historical credentials are neither hidden nor write-protected.
        { type: "plain_text", name: "VAULT_CONFIG_DIR", text: configDir },
        ...(writeToken === null
          ? []
          : [
              {
                type: "secret_text",
                name: "SYNC_WRITE_TOKEN",
                text: writeToken.accessToken ?? writeToken.token,
              },
            ]),
      ],
    };

    const uploadScript = async (withMigrations) => {
      const metadata = withMigrations
        ? { ...metadataBase, migrations: { new_tag: "v1", new_sqlite_classes: ["AgentState"] } }
        : metadataBase;
      const form = new FormData();
      form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
      form.append("worker.js", new Blob([bundled], { type: "application/javascript+module" }), "worker.js");
      uncertain = true;
      const result = await cf(`/workers/scripts/${SCRIPT}`, { method: "PUT", body: form });
      uncertain = result.status === 408 || result.status >= 500;
      return result;
    };

    log("uploading script...");
    let up = await uploadScript(true);
    if (!uncertain && up.status !== 200 && JSON.stringify(up.body ?? "").includes("migration")) {
      log("migration tag already applied, retrying without migrations...");
      up = await uploadScript(false);
    }
    if (up.status !== 200) fail("upload", up);
  } catch (error) {
    if (!uncertain) {
      // Rollback, and loud about its own failure: an id that could not be revoked is the one
      // thing here an operator must act on by hand, and it is unrecoverable from any file.
      const stuck = [];
      for (const id of minted) {
        if (id === "") continue;
        const gone = await revoke(id).catch(() => false);
        if (!gone) stuck.push(id);
      }
      if (minted.length > 0) {
        log(
          stuck.length === 0
            ? `deploy failed — revoked the ${minted.length} token(s) this run created`
            : `deploy failed — COULD NOT REVOKE: ${stuck.join(", ")} — revoke by hand`
        );
      }
      throw error;
    }
    uploadError = error;
  }

  const readTokenId = readToken === undefined ? (agentEnv.READ_TOKEN_ID ?? "") : tokenIdOf(readToken);
  const writeTokenId = !opts.writable
    ? ""
    : writeToken === null
      ? (agentEnv.WRITE_TOKEN_ID ?? "")
      : tokenIdOf(writeToken);
  // Computed from the env as it stood before this run, and written in the same update as the
  // new ids, so no crash between two writes can lose the old ones.
  const retire = retirementPlan(agentEnv, minted, {
    writable: opts.writable,
    minted: minted.length > 0,
    activeIds: [readTokenId, writeTokenId],
  });

  try {
    upsertEnvFile(ROOT, {
      UNCERTAIN_UPLOAD: uncertain ? deployId : "",
      PREVIOUS_AGENT_URL: uncertain && existing.exists ? url : "",
      AGENT_URL: url,
      // An explicit name change requires a separate migration.
      AGENT_SCRIPT: scriptName,
      AGENT_ACCOUNT_ID: ACCOUNT_ID,
      VAULT_CONFIG_DIR: configDir,
      MCP_BEARER: bearer,
      VAULT_NAME: vault,
      AGENT_DENY: deny,
      // The id of whatever is live now: this run's, or the one it chose to keep.
      READ_TOKEN_ID: readTokenId,
      WRITE_TOKEN_ID: writeTokenId,
      // Still owed a revocation until a healthy run clears it.
      PENDING_REVOKE_TOKEN_IDS: retire.join(","),
    }, agentEnvName);
  } catch (error) {
    throw new Error(`upload may be live; failed to record credentials for ${scriptName}; token ids ${minted.join(", ")}: ${error.message}`);
  }
  if (uploadError) throw new Error(`upload uncertain; credentials retained for retry: ${uploadError.message}`);
  log("script uploaded");

  // A deployment never deletes a secret — which is what lets the tokens be kept, and is
  // exactly what would make a writable agent stay writable after a read-only redeploy. So
  // the downgrade has to be performed, not merely not-declared. Loud on failure: the wrong
  // outcome here is an agent that can still write when the operator asked that it could not.
  if (!opts.writable) {
    const dropped = await cf(`/workers/scripts/${SCRIPT}/secrets/SYNC_WRITE_TOKEN`, {
      method: "DELETE",
    });
    if (dropped.status !== 200 && dropped.status !== 204 && dropped.status !== 404) {
      fail("drop-write-secret", dropped);
    }
    if (dropped.status !== 404) log("write capability removed (SYNC_WRITE_TOKEN deleted)");
  }

  const enable = await cf(`/workers/scripts/${SCRIPT}/subdomain`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, previews_enabled: false }),
  });
  if (enable.status !== 200) fail("enable-subdomain", enable);

  const installed = workerLookup("verify agent bindings", await settings());
  if (!installed.result?.bindings?.some((item) => item.name === "VAULT_CONFIG_DIR" && item.text === configDir)) {
    throw new Error("deployed VAULT_CONFIG_DIR was not verified");
  }
  log(`smoke testing ${url}/health ...`);
  const healthy = await waitForHealth({ workerUrl: url });

  // --- retire the pair this deployment replaced --------------------------------
  //
  // Last, and deliberately: the new ids are already on disk, so a failure here costs a manual
  // revocation rather than an agent nobody can find the credentials for. Before /health passed
  // this would have been sabotage — the old token is what a working agent is still using.
  if (!healthy) {
    // Not a rollback: the uploaded script already holds this run's tokens, so revoking them
    // would leave it holding dead credentials that the next run keeps (it reads the secret
    // list, not the ids). Keeping the old pair alive costs only an extra live token until a
    // redeploy that passes /health retires it.
    throw new Error(
      `${url}/health did not answer ok; the superseded vault token(s) were NOT revoked ` +
        `(recorded in ${agentEnvName} for the next run). Re-run the deploy once the Worker is healthy.`
    );
  }
  if (!usableTokens(await activeTokens(), readTokenId, writeTokenId, opts.writable)) {
    throw new Error("agent credentials are no longer active; redeploy to repair them");
  }
  await checkConnector(url, bearer);
  const orphaned = [];
  for (const id of retire) {
    const gone = await revoke(id).catch(() => false);
    if (!gone) orphaned.push(id);
  }
  // A revocation that failed stays owed, so the next run tries again rather than forgetting it.
  upsertEnvFile(ROOT, { PENDING_REVOKE_TOKEN_IDS: orphaned.join(",") }, agentEnvName);
  if (retire.length > 0) {
    log(
      orphaned.length === 0
        ? `revoked ${retire.length} superseded vault token(s)`
        : `COULD NOT REVOKE superseded token(s): ${orphaned.join(", ")} — revoke by hand`
    );
  }

  return {
    url,
    agentEnvName,
    writable: opts.writable,
    scriptName,
    vault,
    keySource,
    orphaned,
    bearerPrint: fingerprint(bearer),
    // The section, not the file: `deploy.mjs --agent` writes one document carrying both this
    // and the vault's, and two files would put the operator back to hunting for halves.
    handoff: mcpHandoffSection({ url, bearer, writable: opts.writable, vaultUrl: SYNC_URL }),
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try {
    await deployAgent(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`\ndeploy-agent failed: ${error.message}`);
    process.exit(1);
  }
}

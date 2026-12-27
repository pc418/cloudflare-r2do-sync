/**
 * Phase-1 search: a bounded scan.
 *
 * The vault is ~19 MiB across ~820 blobs, so fetching and decrypting everything to answer one
 * question is off the table. This filters candidate paths first, then reads blobs newest-first
 * until it runs out of budget, and **says so** when the budget cut it short — a listing that
 * silently truncates reads as "there is nothing else", which is the one answer a search must
 * never give by accident.
 */
import type { FileEntry } from "../../plugin/src/types";
import type { VaultView } from "./vault";

/**
 * The Free plan allows **50 external subrequests per invocation**, and every blob is a `fetch`
 * to the sync Worker. Exceeding it does not degrade, it throws mid-operation.
 */
export const SUBREQUEST_LIMIT = 50;

/** Settings, head and manifest are spent before a single blob is read. */
export const REQUEST_OVERHEAD = 3;

/**
 * What one invocation may spend on blobs, all together.
 *
 * "All together" is the whole point: a search that misses the index scans *and then* advances
 * the index in the same invocation, so two separately-reasonable budgets add up to one that
 * blows the limit. The scan takes from this, the catch-up gets what is left.
 */
export const BLOB_BUDGET = SUBREQUEST_LIMIT - REQUEST_OVERHEAD - 5;

/** Blobs one scan may fetch, when it is the only thing spending. */
export const MAX_SCAN_FILES = 25;
/** Plaintext bytes one search may scan, whichever limit binds first. */
export const MAX_SCAN_BYTES = 2 * 1024 * 1024;
/** Files large enough that they are almost certainly not prose worth grepping. */
export const MAX_FILE_BYTES = 512 * 1024;

export interface SearchHit {
  path: string;
  line: number;
  text: string;
  /**
   * The matched line, plus `context` lines either side when the caller asked for any. By
   * default it is the matched line alone.
   */
  context: string[];
}

/**
 * `grep -C`: lines either side of a match. **Zero by default**, which is grep's own default
 * and therefore the prior any model brings to a tool shaped like grep.
 *
 * The costs are asymmetric, which is what settles it. Too little context costs one cheap
 * follow-up call the caller can choose to make; too much is spent in every context window with
 * no recourse at all — measured at ~35 lines of noise around 7 lines of signal on one outline
 * query, one of those lines an 800-character bullet. An earlier default of 2 matched this
 * tool's original fixed behaviour, which is a compatibility argument this pre-1.0 surface does
 * not have to honour.
 */
export const CONTEXT_DEFAULT = 0;
/**
 * Deliberately small. Context is a *preview* — anything wanting more of a note should `read`
 * it, and a generous cap here would let one high-hit query fill the whole result budget with
 * text nobody asked for.
 */
export const CONTEXT_MAX = 5;

/**
 * The window around one matched line, clamped.
 *
 * Shared by the scan and the index because two copies of this drifted apart is a class of bug
 * where a query returns different-looking answers depending on whether the index was warm.
 */
export function contextLines(lines: string[], index: number, context: number): string[] {
  const n = Math.max(0, Math.min(Math.floor(context), CONTEXT_MAX));
  return lines.slice(Math.max(0, index - n), Math.min(lines.length, index + n + 1));
}

export interface SearchResult {
  hits: SearchHit[];
  /** Notes actually looked at: read over the network for a scan, held in SQLite for an index. */
  scanned: number;
  /**
   * External subrequests this spent on blobs — **attempts**, not successes.
   *
   * A fetch that fails has still been spent, so budgeting on successes lets a run of
   * unreadable blobs walk straight past the limit, and hands the index catch-up a remainder
   * that was already used. Zero for an index query, which touches the network not at all.
   */
  spent: number;
  /** Notes eligible to be looked at. For an index that is the whole indexed vault. */
  candidates: number;
  /** True when the budget or the result cap stopped it before the vault ran out. */
  more: boolean;
  /**
   * Which path answered. The two have genuinely different coverage — a scan sees a budget's
   * worth, an index sees everything it holds — so a result that could not say which one it
   * came from could not honestly describe its own completeness.
   */
  source: "scan" | "index";
}

/** Text-ish extensions. A binary blob would only waste budget and produce noise. */
const TEXT_RE = /\.(md|markdown|txt|canvas|json|ya?ml|csv|ts|js|py|sh|html?|css|toml|ini|org|rst)$/i;

export function isProbablyText(path: string): boolean {
  return TEXT_RE.test(path);
}

/** One interpretation of the request, before choosing SQLite or the network. */
export function prepareSearch(query: string, opts: {
  folder?: string;
  glob?: RegExp | null;
  maxResults: number;
  regex?: boolean;
  context?: number;
}) {
  const folder = opts.folder?.replace(/\/+$/, "");
  return {
    query,
    matches: matcherFor(query, opts.regex === true),
    includes: (path: string) =>
      (!folder || path.startsWith(`${folder}/`)) && (opts.glob == null || opts.glob.test(path)),
    maxResults: Math.max(1, Math.min(opts.maxResults, 100)),
    context: opts.context ?? CONTEXT_DEFAULT,
  };
}

export type SearchPlan = ReturnType<typeof prepareSearch>;

/** True only on an actual extra hit, including one in the last file. */
export function collectLines(plan: SearchPlan, hits: SearchHit[], path: string, text: string): boolean {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!plan.matches(lines[i])) continue;
    if (hits.length >= plan.maxResults) return true;
    hits.push({ path, line: i + 1, text: lines[i], context: contextLines(lines, i, plan.context) });
  }
  return false;
}

/**
 * Compiles the query into a line predicate.
 *
 * Case-insensitive in both modes, so `regex: true` changes the grammar and nothing else. An
 * unparseable pattern fails here, before a single blob is fetched — a search that burned its
 * budget and *then* reported a syntax error would charge the caller for their own typo.
 */
function matcherFor(query: string, regex: boolean): (line: string) => boolean {
  if (query === "") throw new Error("search needs a non-empty query");
  if (!regex) {
    const needle = query.toLowerCase();
    return (line) => line.toLowerCase().includes(needle);
  }
  let re: RegExp;
  try {
    re = new RegExp(query, "i");
  } catch (error) {
    throw new Error(
      `"${query}" is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
  // A fresh `lastIndex` is not a concern without /g, but `test` on a shared object still reads
  // better as a pure predicate.
  return (line) => re.test(line);
}

export async function search(
  view: VaultView,
  files: Record<string, FileEntry>,
  plan: SearchPlan
): Promise<SearchResult> {
  const candidates = Object.keys(files)
    .filter((path) => isProbablyText(path) && plan.includes(path))
    .sort((a, b) => files[b].mtime - files[a].mtime || a.localeCompare(b));
  const hits: SearchHit[] = [];
  let scanned = 0;
  let spent = 0;
  let bytes = 0;
  let more = false;

  for (const path of candidates) {
    // `spent`, not `scanned`: the budget is subrequests, and a failed one is still gone.
    if (spent >= MAX_SCAN_FILES || bytes >= MAX_SCAN_BYTES) {
      more = true;
      break;
    }
    const entry = files[path];
    if (entry.size > MAX_FILE_BYTES) {
      more = true;
      continue;
    }
    let text: string;
    spent++;
    try {
      text = new TextDecoder().decode(await view.read(entry));
    } catch {
      // One unreadable blob is not a failed search. Skipping it silently would be a lie, but
      // it costs the caller nothing to learn the scan was incomplete.
      more = true;
      continue;
    }
    scanned++;
    bytes += entry.size;

    if (collectLines(plan, hits, path, text)) {
      more = true;
      break;
    }
  }

  return { hits, scanned, spent, candidates: candidates.length, more, source: "scan" };
}

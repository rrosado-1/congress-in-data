/**
 * Fetches roll calls from the House Clerk and senate.gov and stores them.
 * The Clerk gets about one request a second, senate.gov one every three seconds, both with an
 * honest User-Agent. senate.gov answers 403 when it decides we're going too fast; we back off
 * for minutes and try again rather than failing the run.
 */
import { fetchWithRetry, userAgent } from "../http.js";
import { log } from "../log.js";
import { sessionYear } from "../normalize.js";
import { HOUSE_CLERK_BASE_URL, houseRollCallUrl, parseHouseRollCall } from "../sources/house-clerk.js";
import { parseSenateVote, parseSenateVoteMenu, senateVoteMenuUrl, senateVoteUrl } from "../sources/senate.js";
import type { JobContext } from "../jobs/context.js";
import { buildVote, type MemberIndex } from "./build.js";
import { storeVote, type StoreOutcome, type VoteSource } from "./store.js";
import type { ParsedVote } from "./types.js";

export interface IngestStats {
  published: number;
  quarantined: number;
  unchanged: number;
  missing: number;
  /** Files that kept failing (HTTP 5xx after retries) and were skipped for this run. */
  failed: number;
  /** Files refused because their roll call ID is already stored from another file (see storeVote). */
  conflicts: number;
  quarantinedIds: string[];
  /**
   * Files missing or failing inside a range that continued past them (a House roll number with
   * later ones present, a Senate vote the menu lists): skipped, and listed in the run summary.
   * House gaps are asked for again on later runs (see syncRecentVotes).
   */
  skipped: string[];
}

export function emptyStats(): IngestStats {
  return { published: 0, quarantined: 0, unchanged: 0, missing: 0, failed: 0, conflicts: 0, quarantinedIds: [], skipped: [] };
}

export function addStats(a: IngestStats, b: IngestStats): IngestStats {
  return {
    published: a.published + b.published,
    quarantined: a.quarantined + b.quarantined,
    unchanged: a.unchanged + b.unchanged,
    missing: a.missing + b.missing,
    failed: a.failed + b.failed,
    conflicts: a.conflicts + b.conflicts,
    quarantinedIds: [...a.quarantinedIds, ...b.quarantinedIds],
    skipped: [...a.skipped, ...b.skipped],
  };
}

/** For logs: the stats with long lists cut short. */
export function brief(stats: IngestStats, n = 20): Record<string, unknown> {
  return { ...stats, quarantinedIds: stats.quarantinedIds.slice(0, n), skipped: stats.skipped.slice(0, n) };
}

/** Most skipped files kept in sync_runs.summary; the count is always complete. */
const SUMMARY_SKIPPED_MAX = 100;

/** Lists skipped files in the run summary (sync_runs.summary.skipped_files), so gaps aren't silent. */
export function recordSkipped(ctx: JobContext, urls: string[]): void {
  if (urls.length === 0) return;
  const list = (ctx.summary.skipped_files as string[] | undefined) ?? [];
  for (const url of urls) if (!list.includes(url) && list.length < SUMMARY_SKIPPED_MAX) list.push(url);
  ctx.summary.skipped_files = list;
  ctx.summary.skipped_count = Number(ctx.summary.skipped_count ?? 0) + urls.length;
}

const SENATE_BACKOFF_MS = [60_000, 180_000, 300_000, 600_000];

/** A source answered with a server error even after retries. One bad file shouldn't stop a run. */
export class SourceError extends Error {}

/** A 4xx other than 404 (a 403 senate.gov keeps sending after the backoff): we're blocked. */
export function isBlocked(error: unknown): boolean {
  return error instanceof SourceError && /HTTP 4\d\d/.test(error.message);
}

/**
 * A source file's body, or "" when it doesn't exist (HTTP 404). The House Clerk answers a missing
 * roll number with HTTP 200 and an `<xml>Error sanitizing file ...` body, and senate.gov a
 * missing file with an HTML page; the parsers return null for both, which also means "no file".
 * Server errors (5xx after retries) throw SourceError; network failures throw as they are.
 */
export async function fetchText(ctx: JobContext, url: string): Promise<string> {
  const sleep = ctx.sleep;
  const senate = new URL(url).hostname.endsWith("senate.gov");
  for (let attempt = 0; ; attempt++) {
    await (senate ? ctx.senateThrottle : ctx.xmlThrottle).wait();
    const response = await fetchWithRetry(url, { headers: { "user-agent": userAgent(ctx.env.contactUrl) } }, { fetchImpl: ctx.fetchImpl, sleep: ctx.sleep });
    if (response.status === 404) return "";
    if (response.ok) return response.text();
    await response.body?.cancel();
    const wait = SENATE_BACKOFF_MS[attempt];
    if (!senate || response.status !== 403 || wait === undefined) throw new SourceError(`HTTP ${response.status} for ${url}`);
    log("warn", "senate.gov refused a request; backing off", { url, status: response.status, waitSeconds: wait / 1000 });
    await sleep(wait);
  }
}

interface IngestOptions {
  force?: boolean;
}

async function ingestOne(
  ctx: JobContext,
  index: MemberIndex,
  source: VoteSource,
  url: string,
  parse: (body: string, url: string) => ParsedVote | null,
  options: IngestOptions,
  stats: IngestStats,
): Promise<StoreOutcome | "missing" | "failed"> {
  let body: string;
  try {
    body = await fetchText(ctx, url);
  } catch (error) {
    // A 4xx other than 404 (or a 403 senate.gov keeps sending) means we're blocked: stop the run.
    // A 5xx is one bad file on their side: skip it, finish the rest, and end the run as partial.
    if (!(error instanceof SourceError) || !/HTTP 5\d\d/.test(error.message)) throw error;
    stats.failed += 1;
    ctx.fetchFailures.push(url);
    log("warn", "source file kept failing; skipped for this run", { url, error: error.message });
    return "failed";
  }
  const parsed = body ? parse(body, url) : null;
  if (!parsed) {
    stats.missing += 1;
    return "missing";
  }
  const built = buildVote(parsed, index);
  const outcome = await storeVote(ctx.sql, source, built, body, options);
  if (outcome === "conflict") {
    stats.conflicts += 1;
    ctx.fetchFailures.push(`${url} (roll call ID ${built.id} is already stored from another file)`);
    // Remembered in sync_runs.summary, so later runs don't take the refused file for a gap and
    // fetch it (and refuse it) again every run. See knownHouseConflicts in jobs/votes.ts.
    if (source === "house-clerk") {
      const list = (ctx.summary.house_conflicts as string[] | undefined) ?? [];
      if (!list.includes(url)) ctx.summary.house_conflicts = [...list, url];
    }
    log("error", "two source files claim one roll call ID; kept the stored one", { id: built.id, url });
    return outcome;
  }
  stats[outcome] += 1;
  if (outcome !== "unchanged") {
    ctx.changedTags.add("votes");
    ctx.changedTags.add(`vote:${built.id}`);
  }
  if (outcome === "quarantined") {
    stats.quarantinedIds.push(built.id);
    log("warn", "vote quarantined", { id: built.id, problems: built.problems });
  }
  return outcome;
}

/** How many missing roll numbers in a row mean we've reached the end of a House year's numbering. */
export const HOUSE_END_AFTER_MISSING = 3;
/**
 * For a year whose session is over (the backfill), a longer run of misses is needed: nothing new
 * will appear there, so a short gap in the middle (files the Clerk was failing to serve) must not
 * pass for the end. Costs a few extra requests once per backfill.
 */
export const HOUSE_END_AFTER_MISSING_COMPLETE = 10;

export interface HouseYearStats extends IngestStats {
  year: number;
  /** The highest roll number found in this walk (or the last one skipped over), 0 if none. */
  lastRoll: number;
  /** Nothing in the year directory yet: a new year before its first vote. Not a failure. */
  empty: boolean;
  /**
   * The misses that ended the walk, when any was a server error rather than the Clerk's "no such
   * file" page. The Clerk has answered both ways past the end of a session, so they aren't counted
   * as failures once the year has votes, but they're listed in the run summary.
   */
  endedOnErrors: string[];
}

export interface HouseWalkOptions extends IngestOptions {
  /** First roll number to ask for (default 1). */
  startAt?: number;
  /**
   * Roll numbers before startAt to fetch again: recent votes (for corrections) and gaps (numbers
   * below the highest stored one that aren't stored). One that's still missing or failing is
   * listed as skipped.
   */
  alsoRefetch?: number[];
  /**
   * Old gaps, asked for once more in case the Clerk has filled them: one that's stored now is
   * kept, and one that's still missing or failing is neither listed as skipped nor a failure.
   */
  quietRefetch?: number[];
  /** Roll numbers that needn't be fetched: already stored (the backfill), or refused before. */
  skip?: Set<number>;
  /** The walk never ends at or before this roll number (the highest already stored). */
  knownLast?: number;
  /** Misses in a row that end the walk (default HOUSE_END_AFTER_MISSING). */
  endAfterMissing?: number;
}

/**
 * House: the Clerk publishes no machine-readable index, and files votes in one directory per
 * year (evs/{year}/roll{NNN}.xml) whose numbers start over at 1. Asks for roll numbers in order
 * until several in a row are missing. Which Congress and session each vote belongs to comes from
 * the file itself.
 */
export async function ingestHouseYear(ctx: JobContext, index: MemberIndex, year: number, options: HouseWalkOptions = {}): Promise<HouseYearStats> {
  const stats = emptyStats();
  const refetch = new Set(options.alsoRefetch ?? []);
  const start = options.startAt ?? 1;
  const endAfter = Math.max(1, options.endAfterMissing ?? HOUSE_END_AFTER_MISSING);
  const knownLast = options.knownLast ?? 0;
  const ingest = (roll: number) => ingestOne(ctx, index, "house-clerk", houseRollCallUrl(year, roll), parseHouseRollCall, { force: options.force }, stats);

  for (const roll of [...refetch].filter((r) => r < start).sort((a, b) => a - b)) {
    const outcome = await ingest(roll);
    if (outcome === "missing" || outcome === "failed") stats.skipped.push(houseRollCallUrl(year, roll));
  }
  for (const roll of [...new Set(options.quietRefetch ?? [])].filter((r) => r < start && !refetch.has(r)).sort((a, b) => a - b)) {
    const url = houseRollCallUrl(year, roll);
    const outcome = await ingest(roll);
    if (outcome === "missing") stats.missing -= 1;
    if (outcome === "failed") {
      stats.failed -= 1;
      const i = ctx.fetchFailures.lastIndexOf(url);
      if (i >= 0) ctx.fetchFailures.splice(i, 1);
    }
  }

  // The Clerk has answered both ways for a roll number past the end of a session: a 200 error
  // page (on Dec 1, 2026 in the morning) and HTTP 500 (that afternoon). So the walk ends after
  // several in a row that are missing or failing. Misses and failures followed by a vote are
  // gaps: skipped, listed in the summary, and asked for again on later runs. The trailing ones
  // aren't counted.
  let trailing: { roll: number; outcome: "missing" | "failed"; url: string }[] = [];
  let lastRoll = start - 1;
  const closeGap = () => {
    stats.skipped.push(...trailing.map((t) => t.url));
    trailing = [];
  };
  for (let roll = start; trailing.length < endAfter || roll <= knownLast; roll++) {
    if (options.skip?.has(roll)) {
      closeGap();
      lastRoll = roll;
      continue;
    }
    const url = houseRollCallUrl(year, roll);
    const outcome = await ingest(roll);
    if (outcome === "missing" || outcome === "failed") {
      trailing.push({ roll, outcome, url });
    } else {
      closeGap();
      lastRoll = roll;
    }
  }

  // If nothing in the year came back at all, failures are real (the Clerk is down), not the end
  // of the numbering: keep them so the run ends as partial. Misses alone mean no votes yet.
  const found = stats.published + stats.quarantined + stats.unchanged + stats.conflicts + (options.skip?.size ?? 0) > 0;
  const endedOnErrors: string[] = [];
  for (const t of trailing) {
    if (t.outcome === "missing") stats.missing -= 1;
    else if (found) {
      stats.failed -= 1;
      endedOnErrors.push(t.url);
      const i = ctx.fetchFailures.lastIndexOf(t.url);
      if (i >= 0) ctx.fetchFailures.splice(i, 1);
    }
  }
  const empty = start === 1 && !found && trailing.every((t) => t.outcome === "missing");
  recordSkipped(ctx, stats.skipped);
  if (endedOnErrors.length > 0) {
    const list = (ctx.summary.house_ended_on_errors as string[] | undefined) ?? [];
    ctx.summary.house_ended_on_errors = [...list, ...endedOnErrors].slice(0, SUMMARY_SKIPPED_MAX);
  }
  if (stats.skipped.length > 0) log("warn", "House roll numbers missing inside the year; skipped", { year, skipped: stats.skipped.slice(0, 50) });
  const result: HouseYearStats = { ...stats, year, lastRoll, empty, endedOnErrors };
  log("info", empty ? "House: no votes in this year's directory yet" : "House year ingested", { year, ...brief(stats, 50), lastRoll, endedOnErrors });
  return result;
}

/**
 * Every roll call of one House session (the backfill): its year's directory from roll 1, skipping
 * stored roll numbers. A session that's over ends only after HOUSE_END_AFTER_MISSING_COMPLETE
 * misses in a row, and never before the highest roll number already stored.
 */
export async function ingestHouseSession(
  ctx: JobContext,
  index: MemberIndex,
  congress: number,
  session: number,
  options: IngestOptions & { skip?: Set<number>; complete?: boolean } = {},
): Promise<HouseYearStats> {
  const knownLast = options.skip && options.skip.size > 0 ? Math.max(...options.skip) : 0;
  return ingestHouseYear(ctx, index, sessionYear(congress, session), {
    force: options.force,
    skip: options.skip,
    knownLast,
    endAfterMissing: options.complete ? HOUSE_END_AFTER_MISSING_COMPLETE : HOUSE_END_AFTER_MISSING,
  });
}

/**
 * Senate: the session's vote menu lists every vote number. Fetch the ones `want` selects
 * (all of them for a backfill; new and recent ones for an incremental run).
 */
export async function ingestSenateSession(
  ctx: JobContext,
  index: MemberIndex,
  congress: number,
  session: number,
  options: IngestOptions & { want?: (voteNumber: number, isoDate: string) => boolean } = {},
): Promise<IngestStats & { menuCount: number; empty: boolean }> {
  const stats = emptyStats();
  const menuBody = await fetchText(ctx, senateVoteMenuUrl(congress, session));
  const menu = menuBody ? parseSenateVoteMenu(menuBody) : null;
  if (!menu) {
    // A new session's menu doesn't exist until its first vote: senate.gov answers 404 or an HTML
    // page. That's "no votes yet", not a failure. (A 5xx still throws in fetchText.)
    log("info", "no Senate vote menu for this session yet", { congress, session });
    return { ...stats, menuCount: 0, empty: true };
  }
  const numbers = menu.votes
    .filter((v) => !options.want || options.want(v.voteNumber, v.isoDate))
    .map((v) => v.voteNumber)
    .sort((a, b) => a - b);
  for (const n of numbers) {
    const url = senateVoteUrl(congress, session, n);
    if ((await ingestOne(ctx, index, "senate", url, parseSenateVote, options, stats)) === "missing") stats.skipped.push(url);
  }
  recordSkipped(ctx, stats.skipped);
  if (stats.missing > 0) log("warn", "Senate votes listed in the menu but not found", { congress, session, missing: stats.missing, skipped: stats.skipped.slice(0, 50) });
  log("info", "Senate session ingested", { congress, session, menuCount: menu.votes.length, fetched: numbers.length, ...brief(stats, 50) });
  return { ...stats, menuCount: menu.votes.length, empty: menu.votes.length === 0 };
}

/**
 * Re-ingest specific stored votes (e.g. quarantined ones after a member data update). A House
 * vote is fetched from the file it was stored from, when given: the year directory it came from
 * isn't always its session's year (a vote on January 1 or 2 of the next year).
 */
export async function reingestVotes(
  ctx: JobContext,
  index: MemberIndex,
  votes: (string | { id: string; sourceUrl: string | null })[],
  options: IngestOptions = { force: true },
): Promise<IngestStats> {
  const stats = emptyStats();
  for (const vote of votes) {
    const id = typeof vote === "string" ? vote : vote.id;
    const stored = typeof vote === "string" ? null : vote.sourceUrl;
    const [chamberCode, c, s, n] = id.split("-");
    const congress = Number(c), session = Number(s), number = Number(n);
    if (chamberCode === "h") {
      const url = stored?.startsWith(`${HOUSE_CLERK_BASE_URL}/`) ? stored : houseRollCallUrl(sessionYear(congress, session), number);
      await ingestOne(ctx, index, "house-clerk", url, parseHouseRollCall, options, stats);
    } else {
      await ingestOne(ctx, index, "senate", senateVoteUrl(congress, session, number), parseSenateVote, options, stats);
    }
  }
  return stats;
}


/**
 * Fetches roll calls from the House Clerk and senate.gov and stores them.
 * The Clerk gets about one request a second, senate.gov one every three seconds, both with an
 * honest User-Agent. senate.gov answers 403 when it decides we're going too fast; we back off
 * for minutes and try again rather than failing the run.
 */
import { fetchWithRetry, userAgent } from "../http.js";
import { log } from "../log.js";
import { sessionYear } from "../normalize.js";
import { houseRollCallUrl, parseHouseRollCall } from "../sources/house-clerk.js";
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
  quarantinedIds: string[];
}

export function emptyStats(): IngestStats {
  return { published: 0, quarantined: 0, unchanged: 0, missing: 0, failed: 0, quarantinedIds: [] };
}

export function addStats(a: IngestStats, b: IngestStats): IngestStats {
  return {
    published: a.published + b.published,
    quarantined: a.quarantined + b.quarantined,
    unchanged: a.unchanged + b.unchanged,
    missing: a.missing + b.missing,
    failed: a.failed + b.failed,
    quarantinedIds: [...a.quarantinedIds, ...b.quarantinedIds],
  };
}

const SENATE_BACKOFF_MS = [60_000, 180_000, 300_000, 600_000];

/** A source answered with a server error even after retries. One bad file shouldn't stop a run. */
export class SourceError extends Error {}

async function fetchText(ctx: JobContext, url: string, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<string> {
  const senate = new URL(url).hostname.endsWith("senate.gov");
  for (let attempt = 0; ; attempt++) {
    await (senate ? ctx.senateThrottle : ctx.xmlThrottle).wait();
    const response = await fetchWithRetry(url, { headers: { "user-agent": userAgent(ctx.env.contactUrl) } });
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

/** How many missing roll numbers in a row mean we've reached the end of a House session. */
const HOUSE_END_AFTER_MISSING = 3;

/**
 * House: the Clerk publishes no machine-readable index, so ask for roll numbers in order until
 * several in a row are missing. Re-fetches the given roll numbers (recent votes) too.
 */
export async function ingestHouseSession(
  ctx: JobContext,
  index: MemberIndex,
  congress: number,
  session: number,
  options: IngestOptions & { startAt?: number; alsoRefetch?: number[]; skip?: Set<number> } = {},
): Promise<IngestStats> {
  const stats = emptyStats();
  const year = sessionYear(congress, session);
  const refetch = new Set(options.alsoRefetch ?? []);
  const start = options.startAt ?? 1;
  for (const roll of [...refetch].filter((r) => r < start).sort((a, b) => a - b)) {
    await ingestOne(ctx, index, "house-clerk", houseRollCallUrl(year, roll), parseHouseRollCall, { force: options.force }, stats);
  }
  // The Clerk has answered both ways for a roll number past the end of a session: a 200 error
  // page (on Dec 1, 2026 in the morning) and HTTP 500 (that afternoon). So the session ends
  // after several in a row that are missing or failing, and those trailing ones aren't counted.
  const trailing: { outcome: "missing" | "failed"; url: string }[] = [];
  for (let roll = start; trailing.length < HOUSE_END_AFTER_MISSING; roll++) {
    if (options.skip?.has(roll)) {
      trailing.length = 0;
      continue;
    }
    const url = houseRollCallUrl(year, roll);
    const outcome = await ingestOne(ctx, index, "house-clerk", url, parseHouseRollCall, options, stats);
    if (outcome === "missing" || outcome === "failed") trailing.push({ outcome, url });
    else trailing.length = 0;
  }
  // If nothing in the session came back at all, the failures are real (the Clerk is down), not
  // the end of the session: keep them so the run ends as partial.
  const found = stats.published + stats.quarantined + stats.unchanged + (options.skip?.size ?? 0) > 0;
  for (const t of trailing) {
    if (t.outcome === "missing") stats.missing -= 1;
    else if (!found) continue;
    else {
      stats.failed -= 1;
      const i = ctx.fetchFailures.lastIndexOf(t.url);
      if (i >= 0) ctx.fetchFailures.splice(i, 1);
    }
  }
  if (stats.missing > 0) log("warn", "House roll numbers missing inside the session", { congress, session, missing: stats.missing });
  log("info", "House session ingested", { congress, session, ...stats, quarantinedIds: stats.quarantinedIds.slice(0, 50) });
  return stats;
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
): Promise<IngestStats & { menuCount: number }> {
  const stats = emptyStats();
  const menuBody = await fetchText(ctx, senateVoteMenuUrl(congress, session));
  const menu = menuBody ? parseSenateVoteMenu(menuBody) : null;
  if (!menu) {
    log("info", "no Senate vote menu for session", { congress, session });
    return { ...stats, menuCount: 0 };
  }
  const numbers = menu.votes
    .filter((v) => !options.want || options.want(v.voteNumber, v.isoDate))
    .map((v) => v.voteNumber)
    .sort((a, b) => a - b);
  for (const n of numbers) {
    await ingestOne(ctx, index, "senate", senateVoteUrl(congress, session, n), parseSenateVote, options, stats);
  }
  if (stats.missing > 0) log("warn", "Senate votes listed in the menu but not found", { congress, session, missing: stats.missing });
  log("info", "Senate session ingested", { congress, session, menuCount: menu.votes.length, fetched: numbers.length, ...stats, quarantinedIds: stats.quarantinedIds.slice(0, 50) });
  return { ...stats, menuCount: menu.votes.length };
}

/** Re-ingest specific stored votes (e.g. quarantined ones after a member data update). */
export async function reingestVotes(ctx: JobContext, index: MemberIndex, ids: string[], options: IngestOptions = { force: true }): Promise<IngestStats> {
  const stats = emptyStats();
  for (const id of ids) {
    const [chamberCode, c, s, n] = id.split("-");
    const congress = Number(c), session = Number(s), number = Number(n);
    if (chamberCode === "h") {
      await ingestOne(ctx, index, "house-clerk", houseRollCallUrl(sessionYear(congress, session), number), parseHouseRollCall, options, stats);
    } else {
      await ingestOne(ctx, index, "senate", senateVoteUrl(congress, session, number), parseSenateVote, options, stats);
    }
  }
  return stats;
}


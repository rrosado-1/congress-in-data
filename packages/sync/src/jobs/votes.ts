/**
 * Vote sync steps shared by the backfill, incremental and nightly jobs.
 */
import { RunStoppedError } from "../budget.js";
import { log } from "../log.js";
import { indexFromData, loadMemberIndex, loadMembers, refreshCurrentMembers } from "../members.js";
import { currentCongress, sessionYear } from "../normalize.js";
import { planVoteSync, sessionLabel, type SessionRef, type VotePlan } from "../sessions.js";
import { HOUSE_CLERK_BASE_URL } from "../sources/house-clerk.js";
import { senateVoteMenuUrl } from "../sources/senate.js";
import { crossCheckHouseSession, type CrossCheckStats } from "../votes/crosscheck.js";
import {
  addStats,
  brief,
  emptyStats,
  ingestHouseSession,
  ingestHouseYear,
  ingestSenateSession,
  isBlocked,
  reingestVotes,
  SourceError,
  type IngestStats,
} from "../votes/ingest.js";
import { pruneRawPayloads } from "../votes/store.js";
import { UNMAPPED_VOTERS, type MemberIndex } from "../votes/build.js";
import type { JobContext } from "./context.js";

export const SESSIONS = [1, 2] as const;

/**
 * A quarantined vote is retried (re-fetched and rebuilt against fresh member data) by the
 * nightly job at most this many times: about a month, so a vote that can't be published (a source
 * error the Clerk never fixes) isn't fetched again forever. A new version of its file found by the
 * usual re-fetch window starts the count over, but by then the vote is a month old and outside
 * that window, so in practice the count is reset by hand:
 *   update votes set quarantine_retries = 0 where id = '...';
 */
export const MAX_QUARANTINE_RETRIES = 30;

export interface VotesSummary {
  congress: number;
  house: IngestStats;
  senate: IngestStats;
  crossCheck: CrossCheckStats[];
}

/**
 * Every roll call of a Congress, both chambers, then the House cross-check.
 * Votes already published are skipped (senate.gov limits how fast we can fetch), so a backfill
 * that stopped part way picks up where it left off; quarantined votes are fetched again. The
 * nightly job re-fetches recent votes for corrections.
 */
export async function syncCongressVotes(
  ctx: JobContext,
  congress: number,
  index: MemberIndex,
  options: { beforeBatch?: () => Promise<void> } = {},
): Promise<VotesSummary> {
  const beforeBatch = options.beforeBatch ?? (async () => {});
  const currentYear = currentCongress(ctx.now()).year;
  let house = emptyStats();
  let senate = emptyStats();
  const crossCheck: CrossCheckStats[] = [];
  for (const session of SESSIONS) {
    await beforeBatch();
    const storedHouse = await storedRolls(ctx, "house", congress, session);
    // A session whose year is over gets the longer end-of-numbering check (see ingestHouseSession).
    const complete = sessionYear(congress, session) < currentYear;
    house = addStats(house, await ingestHouseSession(ctx, index, congress, session, { skip: storedHouse, complete }));
    await beforeBatch();
    const stored = await storedRolls(ctx, "senate", congress, session);
    senate = addStats(senate, await ingestSenateSession(ctx, index, congress, session, { want: (n) => !stored.has(n) }));
  }
  for (const session of SESSIONS) {
    await beforeBatch();
    crossCheck.push(await crossCheckHouseSession(ctx, congress, session));
  }
  const pruned = await pruneRawPayloads(ctx.sql);
  const summary = { congress, house, senate, crossCheck };
  log("info", "votes synced", { congress, house: brief(house, 50), senate: brief(senate, 50), crossCheck, prunedPayloads: pruned });
  return summary;
}

async function storedRolls(ctx: JobContext, chamber: "house" | "senate", congress: number, session: number): Promise<Set<number>> {
  const rows = await ctx.sql<{ roll_number: number }[]>`
    select roll_number from votes where chamber = ${chamber} and congress = ${congress} and session = ${session} and status = 'published'`;
  return new Set(rows.map((r) => r.roll_number));
}

/** The member index from the database, loading members first if it has none but stubs. */
export async function memberIndex(ctx: JobContext): Promise<MemberIndex> {
  const [row] = await ctx.sql<{ n: number }[]>`select count(*)::int as n from members where not is_stub`;
  if (!row || row.n === 0) return indexFromData(await loadMembers(ctx));
  return loadMemberIndex(ctx.sql);
}

const DAY = 24 * 3600_000;

function isoDay(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

/**
 * Where a re-fetch window starts: recentDays before now, or, for the session that just ended
 * (the overlap week), recentDays before its last vote, so the last votes of the old session keep
 * getting corrections even when they're older than the usual window.
 */
function refetchSince(now: Date, recentDays: number, outgoing: boolean, lastVote: Date | null): Date {
  const anchor = outgoing && lastVote && lastVote.getTime() < now.getTime() ? lastVote : now;
  return new Date(anchor.getTime() - recentDays * DAY);
}

export interface RecentVotes {
  plan: VotePlan;
  house: IngestStats;
  senate: IngestStats;
  /**
   * Errors from sources that couldn't be read, in order. Returned rather than thrown, so the run's
   * other steps (retries, the cross-check) still happen; the caller throws the first at the end,
   * so the run still ends failed.
   */
  errors: unknown[];
  /** senate.gov kept refusing us (a 403 after the backoff): nothing more is asked of it this run. */
  senateBlocked: boolean;
}

/**
 * House gaps: roll numbers below a year directory's highest stored roll that aren't stored (they
 * were missing or failing when the walk passed them). A gap is "fresh" while the stored vote just
 * above it is under HOUSE_GAP_FRESH_DAYS old: it's asked for again every run, listed in
 * skipped_files while it's still missing, and a server error on it makes the run partial. After
 * that it's given up: only the Sunday nightly run asks for it again, quietly (found: stored; still
 * missing or failing: not listed, not a failure). So a roll number the Clerk never publishes
 * stops costing a request every run and stops making runs partial after a week.
 */
export const HOUSE_GAP_FRESH_DAYS = 7;

export interface GapRetries {
  /** Fresh gaps asked for per year directory and run, newest first. */
  fresh: number;
  /** Given-up gaps asked for again, quietly, per year directory and run. */
  old: number;
}
export const GAP_RETRIES_INCREMENTAL: GapRetries = { fresh: 20, old: 0 };

/** The nightly run asks for every fresh gap, and on Sundays (UTC) every given-up one too. */
export function nightlyGapRetries(now: Date): GapRetries {
  return { fresh: 1000, old: now.getUTCDay() === 0 ? 1000 : 0 };
}

/** Clerk files refused for claiming a roll call ID stored from another file, as earlier runs recorded them. */
async function knownHouseConflicts(ctx: JobContext): Promise<Set<string>> {
  const rows = await ctx.sql<{ url: string }[]>`
    select distinct jsonb_array_elements_text(summary -> 'house_conflicts') as url from sync_runs
    where jsonb_typeof(summary -> 'house_conflicts') = 'array'`;
  return new Set(rows.map((r) => r.url));
}

/** The House gaps of one year directory, split into fresh and given-up ones (see HOUSE_GAP_FRESH_DAYS). */
export function houseGaps(
  stored: { roll_number: number; voted_at: Date }[],
  refused: Set<number>,
  now: Date,
  limits: GapRetries,
): { fresh: number[]; old: number[] } {
  const at = new Map<number, Date>();
  for (const r of stored) at.set(r.roll_number, r.voted_at);
  const max = Math.max(0, ...at.keys());
  const freshSince = now.getTime() - HOUSE_GAP_FRESH_DAYS * DAY;
  const fresh: number[] = [];
  const old: number[] = [];
  let above = at.get(max);
  for (let n = max - 1; n >= 1; n--) {
    const here = at.get(n);
    if (here) {
      above = here;
      continue;
    }
    if (refused.has(n)) continue;
    if (above && above.getTime() >= freshSince) {
      if (fresh.length < limits.fresh) fresh.push(n);
    } else if (old.length < limits.old) {
      old.push(n);
    }
    if (fresh.length >= limits.fresh && old.length >= limits.old) break;
  }
  return { fresh, old };
}

/**
 * New roll calls, plus a re-fetch of the last few days' votes (the window in which the
 * unitedstates scraper finds most corrections), for each session in the plan: the current one,
 * and during the week after a session boundary the one that just ended too (see sessions.ts).
 *
 * - House, per year directory: the walk starts after the highest stored roll number, and gaps
 *   below it (roll numbers that were missing or failing when the walk passed them) are asked for
 *   again (see HOUSE_GAP_FRESH_DAYS). Files refused for an ID conflict aren't gaps.
 * - A House year directory or Senate menu that doesn't exist yet means "no votes yet" and is noted
 *   in the run summary. A Senate menu that's missing or unreadable for a session that already has
 *   stored votes is an error.
 * - A server error in one source doesn't keep the others from being read; a senate.gov block
 *   (403 after the backoff) ends the Senate part of the run.
 */
export async function syncRecentVotes(
  ctx: JobContext,
  index: MemberIndex,
  now = ctx.now(),
  recentDays = 3,
  gapRetries: GapRetries = GAP_RETRIES_INCREMENTAL,
): Promise<RecentVotes> {
  const plan = planVoteSync(now);
  ctx.summary.vote_sessions = plan.sessions.map(sessionLabel);
  ctx.summary.house_years = plan.houseYears;
  if (plan.overlap) ctx.summary.overlap_week = true;
  const empty: string[] = [];
  const errors: unknown[] = [];
  let senateBlocked = false;
  const attempt = async (what: string, step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      if (error instanceof RunStoppedError) throw error;
      if (what.startsWith("Senate") && isBlocked(error)) senateBlocked = true;
      log("error", `${what}: failed; going on with the other sources`, { error: error instanceof Error ? error.message : String(error) });
      errors.push(error);
    }
  };

  let house = emptyStats();
  let freshAsked = 0;
  let oldAsked = 0;
  let conflicts: Set<string> | null = null;
  for (const year of plan.houseYears) {
    await attempt(`House ${year}`, async () => {
      const prefix = `${HOUSE_CLERK_BASE_URL}/${year}/`;
      const stored = await ctx.sql<{ roll_number: number; voted_at: Date }[]>`
        select roll_number, voted_at from votes
        where chamber = 'house' and starts_with(source_url, ${prefix})`;
      const max = stored.reduce((m, r) => Math.max(m, r.roll_number), 0);
      conflicts ??= await knownHouseConflicts(ctx);
      const refused = new Set<number>();
      for (const url of conflicts) {
        const m = url.startsWith(prefix) ? url.slice(prefix.length).match(/^roll(\d+)\.xml$/) : null;
        if (m) refused.add(Number(m[1]));
      }
      const last = stored.reduce<Date | null>((m, r) => (m && m >= r.voted_at ? m : r.voted_at), null);
      const outgoing = plan.sessions.some((s) => s.outgoing && s.year === year);
      const since = refetchSince(now, recentDays, outgoing, last);
      const recent = stored.filter((r) => r.voted_at >= since).map((r) => r.roll_number);
      const gaps = houseGaps(stored, refused, now, gapRetries);
      freshAsked += gaps.fresh.length;
      oldAsked += gaps.old.length;
      const stats = await ingestHouseYear(ctx, index, year, {
        startAt: max + 1,
        alsoRefetch: [...recent, ...gaps.fresh],
        quietRefetch: gaps.old,
        skip: refused,
      });
      if (stats.empty) empty.push(`house ${year}`);
      house = addStats(house, stats);
    });
  }
  if (freshAsked > 0) ctx.summary.house_gaps_asked = freshAsked;
  if (oldAsked > 0) ctx.summary.house_old_gaps_asked = oldAsked;

  let senate = emptyStats();
  for (const s of plan.sessions) {
    if (senateBlocked) break;
    await attempt(`Senate ${sessionLabel(s)}`, async () => {
      const storedSenate = await storedRolls(ctx, "senate", s.congress, s.session);
      const [last] = await ctx.sql<{ at: Date | null }[]>`
        select max(voted_at) as at from votes where chamber = 'senate' and congress = ${s.congress} and session = ${s.session}`;
      const cutoff = isoDay(refetchSince(now, recentDays, s.outgoing, last?.at ?? null));
      const stats = await ingestSenateSession(ctx, index, s.congress, s.session, {
        want: (n, isoDate) => !storedSenate.has(n) || isoDate >= cutoff,
      });
      senate = addStats(senate, stats);
      if (stats.empty) {
        // "No votes yet" only for a session with nothing stored. Otherwise the menu moved, broke or
        // is down behind an HTML page, and new votes would stop arriving without a failed run.
        if (last?.at) {
          throw new SourceError(
            `the senate.gov vote menu for ${sessionLabel(s)} is missing, unreadable or empty, but votes of this session are already stored (${senateVoteMenuUrl(s.congress, s.session)})`,
          );
        }
        empty.push(`senate ${sessionLabel(s)}`);
      }
    });
  }
  if (senateBlocked) ctx.summary.senate_blocked = true;

  if (empty.length > 0) ctx.summary.empty_indexes = empty;
  return { plan, house, senate, errors, senateBlocked };
}

export interface RetryStats extends IngestStats {
  considered: number;
  /** Votes that reached MAX_QUARANTINE_RETRIES in this run and won't be retried again. */
  gaveUp: string[];
}

/**
 * Re-fetches and rebuilds quarantined votes against the current member data. Only votes stored
 * before the latest member refresh are tried (nothing else could have changed for them), at most
 * MAX_QUARANTINE_RETRIES times each, and never those Congress.gov's cross-check disagrees with
 * (the cross-check clears those itself).
 */
export async function retryQuarantined(
  ctx: JobContext,
  index: MemberIndex,
  options: {
    sessions?: SessionRef[];
    limit: number;
    /** Leave Senate votes out (senate.gov is refusing us this run). */
    houseOnly?: boolean;
    /** Count the retry toward MAX_QUARANTINE_RETRIES (default true; the overlap week's don't). */
    count?: boolean;
  },
): Promise<RetryStats> {
  const keys = options.sessions?.map((s) => s.congress * 10 + s.session) ?? null;
  const rows = await ctx.sql<{ id: string; source_url: string | null }[]>`
    select v.id, v.source_url from votes v
    where v.status = 'quarantined'
      and coalesce(v.quarantine_reason, '') not like 'Congress.gov disagrees%'
      and v.quarantine_retries < ${MAX_QUARANTINE_RETRIES}
      and v.updated_at < (select max(m.updated_at) from members m)
      and (${keys === null}::boolean or (v.congress * 10 + v.session) = any(${keys ?? []}::int[]))
      and (${!options.houseOnly}::boolean or v.chamber = 'house')
    order by v.voted_at desc
    limit ${options.limit}`;
  const votes = rows.map((r) => ({ id: r.id, sourceUrl: r.source_url }));
  const stats = votes.length > 0 ? await reingestVotes(ctx, index, votes) : emptyStats();
  let gaveUp: string[] = [];
  if (stats.quarantinedIds.length > 0 && options.count !== false) {
    const counted = await ctx.sql<{ id: string; retries: number }[]>`
      update votes set quarantine_retries = quarantine_retries + 1
      where id = any(${stats.quarantinedIds}::text[]) and status = 'quarantined'
      returning id, quarantine_retries as retries`;
    gaveUp = counted.filter((c) => c.retries >= MAX_QUARANTINE_RETRIES).map((c) => c.id);
    if (gaveUp.length > 0) {
      log("warn", "stopped retrying quarantined votes; they stay hidden until their source file changes", {
        ids: gaveUp,
        retries: MAX_QUARANTINE_RETRIES,
      });
    }
  }
  return { ...stats, considered: votes.length, gaveUp };
}

/** How often the 30-minute sync may refresh current members during the overlap week. */
export const MEMBER_REFRESH_INTERVAL_MS = 3 * 3600_000;

/**
 * During the overlap week, new members' first votes can arrive before congress-legislators lists
 * them. The 30-minute sync then refreshes the current members (one small file on GitHub Pages, no
 * API quota) when a vote in the overlap sessions is quarantined for an unknown voter, at most once
 * every MEMBER_REFRESH_INTERVAL_MS.
 */
export async function shouldRefreshMembers(ctx: JobContext, sessions: SessionRef[], now: Date): Promise<boolean> {
  const keys = sessions.map((s) => s.congress * 10 + s.session);
  const [waiting] = await ctx.sql<{ n: number }[]>`
    select count(*)::int as n from votes
    where status = 'quarantined' and (congress * 10 + session) = any(${keys}::int[])
      and quarantine_retries < ${MAX_QUARANTINE_RETRIES}
      and quarantine_reason like ${`%${UNMAPPED_VOTERS}%`}`;
  if (!waiting || waiting.n === 0) return false;
  const [recent] = await ctx.sql<{ n: number }[]>`
    select count(*)::int as n from sync_runs
    where job = 'incremental' and summary ->> 'members_refreshed' is not null
      and started_at > ${new Date(now.getTime() - MEMBER_REFRESH_INTERVAL_MS)}`;
  return !recent || recent.n === 0;
}

/**
 * The 30-minute sync's extra step in the overlap week: refresh members if new ones are missing,
 * then retry the quarantined votes of the overlap sessions. Returns the index to use afterwards.
 */
export async function retryNewMembersVotes(ctx: JobContext, index: MemberIndex, plan: VotePlan, options: { houseOnly?: boolean } = {}): Promise<RetryStats | null> {
  if (!plan.overlap) return null;
  let current = index;
  if (await shouldRefreshMembers(ctx, plan.sessions, ctx.now())) {
    // Best effort: if congress-legislators can't be read, the votes wait for the next try (the
    // next run, or the nightly job's full load) rather than failing this run.
    try {
      ctx.summary.members_refreshed = await refreshCurrentMembers(ctx);
      current = await loadMemberIndex(ctx.sql);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.summary.members_refresh_error = message;
      log("warn", "couldn't refresh current members; quarantined votes wait for the next try", { error: message });
    }
  }
  // These retries follow member refreshes, up to 8 a day for a week, so they don't count toward
  // the retry cap; the nightly ones do.
  const retried = await retryQuarantined(ctx, current, { sessions: plan.sessions, limit: 50, houseOnly: options.houseOnly, count: false });
  ctx.summary.quarantine_retry = { considered: retried.considered, published: retried.published, quarantined: retried.quarantined, gaveUp: retried.gaveUp };
  return retried;
}

/**
 * Nightly: re-fetch the last week (and every House gap), retry quarantined votes against fresh
 * member data, cross-check the House. Each step and each session's cross-check runs even when an
 * earlier one failed (an empty new session mustn't stop the old one being checked); the first
 * error is thrown at the end, so the run still ends failed.
 */
export async function reconcileVotes(ctx: JobContext, index: MemberIndex, now = ctx.now()): Promise<void> {
  const recent = await syncRecentVotes(ctx, index, now, 7, nightlyGapRetries(now));
  const errors = [...recent.errors];
  const step = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RunStoppedError) throw error;
      log("error", `${what}: failed; going on with the other steps`, { error: error instanceof Error ? error.message : String(error) });
      errors.push(error);
      return null;
    }
  };
  const retried = await step("quarantine retry", () => retryQuarantined(ctx, index, { limit: 200, houseOnly: recent.senateBlocked }));
  if (retried) ctx.summary.quarantine_retry = { considered: retried.considered, published: retried.published, quarantined: retried.quarantined, gaveUp: retried.gaveUp };
  const checks: Record<string, CrossCheckStats | null> = {};
  for (const s of recent.plan.sessions) {
    checks[sessionLabel(s)] = await step(`cross-check ${sessionLabel(s)}`, () => crossCheckHouseSession(ctx, s.congress, s.session));
  }
  const pruned = await step("prune raw payloads", () => pruneRawPayloads(ctx.sql));
  log("info", "nightly votes reconcile", {
    sessions: recent.plan.sessions.map(sessionLabel),
    house: brief(recent.house),
    senate: brief(recent.senate),
    retriedQuarantined: retried ? { ...brief(retried, 50), considered: retried.considered, gaveUp: retried.gaveUp } : null,
    checks,
    prunedPayloads: pruned,
  });
  if (errors.length > 0) throw errors[0];
}

/**
 * Vote sync steps shared by the backfill, incremental and nightly jobs.
 */
import { RunStoppedError } from "../budget.js";
import { log } from "../log.js";
import { indexFromData, loadMemberIndex, loadMembers, refreshCurrentMembers } from "../members.js";
import { currentCongress, sessionYear } from "../normalize.js";
import { planVoteSync, sessionLabel, type SessionRef, type VotePlan } from "../sessions.js";
import { HOUSE_CLERK_BASE_URL } from "../sources/house-clerk.js";
import { crossCheckHouseSession, type CrossCheckStats } from "../votes/crosscheck.js";
import {
  addStats,
  brief,
  emptyStats,
  ingestHouseSession,
  ingestHouseYear,
  ingestSenateSession,
  reingestVotes,
  type IngestStats,
} from "../votes/ingest.js";
import { pruneRawPayloads } from "../votes/store.js";
import { UNMAPPED_VOTERS, type MemberIndex } from "../votes/build.js";
import type { JobContext } from "./context.js";

export const SESSIONS = [1, 2] as const;

/**
 * A quarantined vote is retried (re-fetched and rebuilt against fresh member data) at most this
 * many times; after that it stays quarantined until its source file changes, which starts the
 * count over. About a month of nightly retries, so a vote that can't be published (a source
 * error the Clerk never fixes) isn't fetched again forever. To retry one by hand afterwards:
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

/** The member index from the database, loading members first if the table is empty. */
export async function memberIndex(ctx: JobContext): Promise<MemberIndex> {
  const [row] = await ctx.sql<{ n: number }[]>`select count(*)::int as n from members`;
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
}

/**
 * New roll calls, plus a re-fetch of the last few days' votes (the window in which the
 * unitedstates scraper finds most corrections), for each session in the plan: the current one,
 * and during the week after a session boundary the one that just ended too (see sessions.ts).
 * A House year directory or Senate menu that doesn't exist yet means "no votes yet" and is noted
 * in the run summary; a server error in one source doesn't keep the others from being read, but
 * still fails the run, as before.
 */
export async function syncRecentVotes(ctx: JobContext, index: MemberIndex, now = ctx.now(), recentDays = 3): Promise<RecentVotes> {
  const plan = planVoteSync(now);
  ctx.summary.vote_sessions = plan.sessions.map(sessionLabel);
  ctx.summary.house_years = plan.houseYears;
  if (plan.overlap) ctx.summary.overlap_week = true;
  const empty: string[] = [];
  const errors: unknown[] = [];
  const attempt = async (what: string, step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      if (error instanceof RunStoppedError) throw error;
      log("error", `${what}: failed; going on with the other sources`, { error: error instanceof Error ? error.message : String(error) });
      errors.push(error);
    }
  };

  let house = emptyStats();
  for (const year of plan.houseYears) {
    await attempt(`House ${year}`, async () => {
      const prefix = `${HOUSE_CLERK_BASE_URL}/${year}/`;
      const [stored] = await ctx.sql<{ max: number | null; last: Date | null }[]>`
        select max(roll_number) as max, max(voted_at) as last from votes
        where chamber = 'house' and starts_with(source_url, ${prefix})`;
      const outgoing = plan.sessions.some((s) => s.outgoing && s.year === year);
      const since = refetchSince(now, recentDays, outgoing, stored?.last ?? null);
      const recent = await ctx.sql<{ roll_number: number }[]>`
        select roll_number from votes
        where chamber = 'house' and starts_with(source_url, ${prefix}) and voted_at >= ${since}`;
      const stats = await ingestHouseYear(ctx, index, year, {
        startAt: (stored?.max ?? 0) + 1,
        alsoRefetch: recent.map((r) => r.roll_number),
      });
      if (stats.empty) empty.push(`house ${year}`);
      house = addStats(house, stats);
    });
  }

  let senate = emptyStats();
  for (const s of plan.sessions) {
    await attempt(`Senate ${sessionLabel(s)}`, async () => {
      const storedSenate = await storedRolls(ctx, "senate", s.congress, s.session);
      const [last] = await ctx.sql<{ at: Date | null }[]>`
        select max(voted_at) as at from votes where chamber = 'senate' and congress = ${s.congress} and session = ${s.session}`;
      const cutoff = isoDay(refetchSince(now, recentDays, s.outgoing, last?.at ?? null));
      const stats = await ingestSenateSession(ctx, index, s.congress, s.session, {
        want: (n, isoDate) => !storedSenate.has(n) || isoDate >= cutoff,
      });
      if (stats.empty) empty.push(`senate ${sessionLabel(s)}`);
      senate = addStats(senate, stats);
    });
  }

  if (empty.length > 0) ctx.summary.empty_indexes = empty;
  if (errors.length > 0) throw errors[0];
  return { plan, house, senate };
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
export async function retryQuarantined(ctx: JobContext, index: MemberIndex, options: { sessions?: SessionRef[]; limit: number }): Promise<RetryStats> {
  const keys = options.sessions?.map((s) => s.congress * 10 + s.session) ?? null;
  const rows = await ctx.sql<{ id: string }[]>`
    select v.id from votes v
    where v.status = 'quarantined'
      and coalesce(v.quarantine_reason, '') not like 'Congress.gov disagrees%'
      and v.quarantine_retries < ${MAX_QUARANTINE_RETRIES}
      and v.updated_at < (select max(m.updated_at) from members m)
      and (${keys === null}::boolean or (v.congress * 10 + v.session) = any(${keys ?? []}::int[]))
    order by v.voted_at desc
    limit ${options.limit}`;
  const ids = rows.map((r) => r.id);
  const stats = ids.length > 0 ? await reingestVotes(ctx, index, ids) : emptyStats();
  let gaveUp: string[] = [];
  if (stats.quarantinedIds.length > 0) {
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
  return { ...stats, considered: ids.length, gaveUp };
}

/**
 * During the overlap week, new members' first votes can arrive before congress-legislators lists
 * them. The 30-minute sync then refreshes the current members (one small file, no API quota) when
 * a vote in the overlap sessions is quarantined for an unknown voter, at most once a day.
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
      and started_at > ${new Date(now.getTime() - DAY)}`;
  return !recent || recent.n === 0;
}

/**
 * The 30-minute sync's extra step in the overlap week: refresh members if new ones are missing,
 * then retry the quarantined votes of the overlap sessions. Returns the index to use afterwards.
 */
export async function retryNewMembersVotes(ctx: JobContext, index: MemberIndex, plan: VotePlan): Promise<RetryStats | null> {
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
  const retried = await retryQuarantined(ctx, current, { sessions: plan.sessions, limit: 50 });
  ctx.summary.quarantine_retry = { considered: retried.considered, published: retried.published, quarantined: retried.quarantined, gaveUp: retried.gaveUp };
  return retried;
}

/** Nightly: re-fetch the last week, retry quarantined votes against fresh member data, cross-check the House. */
export async function reconcileVotes(ctx: JobContext, index: MemberIndex, now = ctx.now()): Promise<void> {
  const recent = await syncRecentVotes(ctx, index, now, 7);
  const retried = await retryQuarantined(ctx, index, { limit: 200 });
  ctx.summary.quarantine_retry = { considered: retried.considered, published: retried.published, quarantined: retried.quarantined, gaveUp: retried.gaveUp };
  const checks: CrossCheckStats[] = [];
  for (const s of recent.plan.sessions) checks.push(await crossCheckHouseSession(ctx, s.congress, s.session));
  const pruned = await pruneRawPayloads(ctx.sql);
  log("info", "nightly votes reconcile", {
    sessions: recent.plan.sessions.map(sessionLabel),
    house: brief(recent.house),
    senate: brief(recent.senate),
    retriedQuarantined: { ...brief(retried, 50), considered: retried.considered, gaveUp: retried.gaveUp },
    checks,
    prunedPayloads: pruned,
  });
}

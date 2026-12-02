/**
 * Vote sync steps shared by the backfill, incremental and nightly jobs.
 */
import { log } from "../log.js";
import { indexFromData, loadMemberIndex, loadMembers } from "../members.js";
import { currentCongress } from "../normalize.js";
import { crossCheckHouseSession, type CrossCheckStats } from "../votes/crosscheck.js";
import { addStats, emptyStats, ingestHouseSession, ingestSenateSession, reingestVotes, type IngestStats } from "../votes/ingest.js";
import { pruneRawPayloads } from "../votes/store.js";
import type { MemberIndex } from "../votes/build.js";
import type { JobContext } from "./context.js";

export const SESSIONS = [1, 2] as const;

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
  let house = emptyStats();
  let senate = emptyStats();
  const crossCheck: CrossCheckStats[] = [];
  for (const session of SESSIONS) {
    await beforeBatch();
    const storedHouse = await storedRolls(ctx, "house", congress, session);
    house = addStats(house, await ingestHouseSession(ctx, index, congress, session, { skip: storedHouse }));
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
  log("info", "votes synced", {
    congress,
    house: { ...house, quarantinedIds: house.quarantinedIds.slice(0, 50) },
    senate: { ...senate, quarantinedIds: senate.quarantinedIds.slice(0, 50) },
    crossCheck,
    prunedPayloads: pruned,
  });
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

function isoDaysAgo(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY).toISOString().slice(0, 10);
}

/**
 * New roll calls in the current session, plus a re-fetch of the last few days' votes
 * (the window in which the unitedstates scraper finds most corrections).
 */
export async function syncRecentVotes(ctx: JobContext, index: MemberIndex, now = new Date(), recentDays = 3): Promise<{ house: IngestStats; senate: IngestStats }> {
  const { congress, session } = currentCongress(now);
  const since = new Date(now.getTime() - recentDays * DAY);

  const [houseMax] = await ctx.sql<{ max: number | null }[]>`
    select max(roll_number) as max from votes where chamber = 'house' and congress = ${congress} and session = ${session}`;
  const recentHouse = await ctx.sql<{ roll_number: number }[]>`
    select roll_number from votes where chamber = 'house' and congress = ${congress} and session = ${session} and voted_at >= ${since}`;
  const house = await ingestHouseSession(ctx, index, congress, session, {
    startAt: (houseMax?.max ?? 0) + 1,
    alsoRefetch: recentHouse.map((r) => r.roll_number),
  });

  const storedSenate = await storedRolls(ctx, "senate", congress, session);
  const cutoff = isoDaysAgo(now, recentDays);
  const senate = await ingestSenateSession(ctx, index, congress, session, {
    want: (n, isoDate) => !storedSenate.has(n) || isoDate >= cutoff,
  });
  return { house, senate };
}

/** Nightly: re-fetch the last week, retry quarantined votes against fresh member data, cross-check the House. */
export async function reconcileVotes(ctx: JobContext, index: MemberIndex, now = new Date()): Promise<void> {
  const { congress, session } = currentCongress(now);
  const recent = await syncRecentVotes(ctx, index, now, 7);
  const quarantined = await ctx.sql<{ id: string }[]>`
    select id from votes where congress = ${congress} and status = 'quarantined'
      and coalesce(quarantine_reason, '') not like 'Congress.gov disagrees%'
    order by voted_at desc limit 200`;
  const retried = await reingestVotes(ctx, index, quarantined.map((q) => q.id));
  const checks = [await crossCheckHouseSession(ctx, congress, session)];
  const pruned = await pruneRawPayloads(ctx.sql);
  log("info", "nightly votes reconcile", { recent, retriedQuarantined: { ...retried, quarantinedIds: retried.quarantinedIds.slice(0, 50) }, checks, prunedPayloads: pruned });
}

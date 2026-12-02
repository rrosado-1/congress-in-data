/**
 * Cross-checks stored House votes (from the Clerk) against Congress.gov's /house-vote copy:
 * same roll numbers, same per-party totals, same member positions. A mismatch quarantines the vote.
 *
 * Shapes checked against live responses on Dec 1, 2026:
 * - list: { houseRollCallVotes: [{ rollCallNumber, updateDate, ... }], pagination: { count, next } }
 * - item: { houseRollCallVote: { votePartyTotal: [{ voteParty, yeaTotal, nayTotal, presentTotal, notVotingTotal }] } }
 *   (the Speaker election has { candidate, total } entries instead, with no Present or Not Voting
 *   entries; an election is checked on those totals alone, one request)
 * - members: { houseRollCallVoteMemberVotes: { results: [{ bioguideID, voteCast, voteParty, voteState }] } }
 *   returns every member in one response; limit/offset don't page it.
 * Congress.gov says it carries votes tied to legislation and adds others later, so a vote it
 * doesn't list yet is recorded as "not_listed", not as a mismatch.
 */
import { MAX_PAGE_SIZE } from "../congress-gov/client.js";
import { log } from "../log.js";
import { normalizePosition, voteId, type VotePosition } from "../normalize.js";
import type { JobContext } from "../jobs/context.js";
import type { Totals } from "./types.js";
import { compareCandidateTotals, fmtTotals } from "./build.js";
import { recordCrossCheck, type CrossCheck } from "./store.js";

type Json = Record<string, unknown>;

/** Untyped GET: the generated spec doesn't describe these response wrappers. */
async function get(ctx: JobContext, path: string, query: Record<string, string | number> = {}): Promise<Json> {
  const { data, error, response } = await (ctx.congressGov.GET as unknown as (p: string, o: unknown) => Promise<{ data?: Json; error?: unknown; response: Response }>)(
    path,
    { params: { query } },
  );
  if (error || !response.ok || !data) throw new Error(`Congress.gov ${path}: HTTP ${response.status}`);
  return data;
}

/** Congress.gov answered 404 for a session's /house-vote listing. */
export class ListingNotFoundError extends Error {}

export interface CongressGovListing {
  rollNumber: number;
  updateDate: string;
}

export async function listHouseVotes(ctx: JobContext, congress: number, session: number): Promise<CongressGovListing[]> {
  const out: CongressGovListing[] = [];
  for (let offset = 0; ; offset += MAX_PAGE_SIZE) {
    let page: Json;
    try {
      page = await get(ctx, `/house-vote/${congress}/${session}`, { limit: MAX_PAGE_SIZE, offset });
    } catch (error) {
      // What a 404 means depends on what's stored (see crossCheckHouseSession).
      if (offset === 0 && error instanceof Error && / HTTP 404$/.test(error.message)) throw new ListingNotFoundError(error.message);
      throw error;
    }
    const items = (page.houseRollCallVotes ?? []) as Json[];
    for (const v of items) out.push({ rollNumber: Number(v.rollCallNumber), updateDate: String(v.updateDate ?? "") });
    const count = Number((page.pagination as Json | undefined)?.count ?? 0);
    if (items.length === 0 || offset + MAX_PAGE_SIZE >= count) break;
  }
  return out;
}

interface StoredPosition {
  bioguide_id: string;
  position: VotePosition;
  party_at_vote: string;
}

function totalsFromRows(rows: { position: VotePosition }[]): Totals {
  const t: Totals = { yea: 0, nay: 0, present: 0, not_voting: 0 };
  for (const r of rows) t[r.position] += 1;
  return t;
}

/** Pure comparison, exported for tests. Returns a list of differences (empty = match). */
export function compareHouseVote(stored: StoredPosition[], item: Json, members: Json): string[] {
  const diffs: string[] = [];
  const partyTotals = ((item.houseRollCallVote as Json | undefined)?.votePartyTotal ?? []) as Json[];
  for (const p of partyTotals) {
    if (!("voteParty" in p)) continue; // candidate totals (Speaker election)
    const party = String(p.voteParty);
    const theirs: Totals = {
      yea: Number(p.yeaTotal ?? 0),
      nay: Number(p.nayTotal ?? 0),
      present: Number(p.presentTotal ?? 0),
      not_voting: Number(p.notVotingTotal ?? 0),
    };
    const mine = totalsFromRows(stored.filter((r) => r.party_at_vote === party));
    if (mine.yea !== theirs.yea || mine.nay !== theirs.nay || mine.present !== theirs.present || mine.not_voting !== theirs.not_voting) {
      diffs.push(`${party} totals ${fmtTotals(mine)} vs Congress.gov ${fmtTotals(theirs)}`);
    }
  }
  const results = ((members.houseRollCallVoteMemberVotes as Json | undefined)?.results ?? []) as Json[];
  const theirPositions = new Map<string, string>();
  for (const r of results) theirPositions.set(String(r.bioguideID ?? r.bioguideId ?? ""), String(r.voteCast ?? ""));
  const mine = new Map(stored.map((r) => [r.bioguide_id, r.position]));
  const differing: string[] = [];
  for (const [id, cast] of theirPositions) {
    const pos = normalizePosition(cast);
    if (!mine.has(id)) differing.push(`${id} only on Congress.gov`);
    else if (pos !== mine.get(id)) differing.push(`${id} ${mine.get(id)} vs ${cast}`);
  }
  for (const id of mine.keys()) if (!theirPositions.has(id)) differing.push(`${id} missing on Congress.gov`);
  if (differing.length > 0) diffs.push(`${differing.length} member position(s) differ: ${differing.slice(0, 5).join(", ")}`);
  return diffs;
}

/**
 * An election (votes.kind = 'election') against Congress.gov's candidate totals. Congress.gov
 * leaves out the Present and Not Voting lines, so only named candidates are compared.
 * Returns a list of differences (empty = match).
 */
export function compareHouseElection(choices: string[], item: Json): string[] {
  const entries = ((item.houseRollCallVote as Json | undefined)?.votePartyTotal ?? []) as Json[];
  const theirs = entries.filter((e) => "candidate" in e).map((e) => ({ candidate: String(e.candidate), total: Number(e.total ?? 0) }));
  if (theirs.length === 0) return ["Congress.gov lists no candidate totals"];
  const named = new Set(theirs.map((t) => t.candidate));
  const skip = new Set(["present", "not voting"]);
  return compareCandidateTotals(
    choices.filter((c) => named.has(c) || !skip.has(c.toLowerCase())),
    theirs,
  );
}

export interface CrossCheckStats {
  checked: number;
  matched: number;
  mismatched: number;
  notListed: number;
  skipped: number;
  mismatchedIds: string[];
}

/**
 * Checks every stored House vote in a session that hasn't been checked since Congress.gov last
 * updated it. Costs one list page per 250 votes plus two requests per vote checked.
 */
export async function crossCheckHouseSession(ctx: JobContext, congress: number, session: number, options: { recheckAll?: boolean } = {}): Promise<CrossCheckStats> {
  const stats: CrossCheckStats = { checked: 0, matched: 0, mismatched: 0, notListed: 0, skipped: 0, mismatchedIds: [] };
  const stored = await ctx.sql<{ id: string; roll_number: number; check: CrossCheck | null; reason: string | null; kind: string }[]>`
    select id, roll_number, official_totals -> 'congress_gov' as check, quarantine_reason as reason, kind
    from votes where chamber = 'house' and congress = ${congress} and session = ${session}
    order by roll_number`;
  // Nothing stored (a new session before its first vote): nothing to check, and no request spent.
  if (stored.length === 0) return stats;
  let listed: CongressGovListing[];
  try {
    listed = await listHouseVotes(ctx, congress, session);
  } catch (error) {
    if (!(error instanceof ListingNotFoundError)) throw error;
    // A 404 is "no listing yet" only for a session Congress.gov has never listed a vote of (a new
    // session: its first votes are stored before Congress.gov catches up). For a session it has
    // listed before, the 404 is an outage or a changed address: recording every vote as
    // "not listed" would drop their Congress.gov checks (and publish votes held back because
    // Congress.gov disagreed). So nothing is written, and the run fails.
    const everListed = stored.filter((v) => v.check && v.check.status !== "not_listed").length;
    if (everListed > 0) {
      throw new Error(
        `${error.message}, but ${everListed} of this session's stored votes were in its listing before; cross-check of ${congress}-${session} skipped, nothing written`,
      );
    }
    log("info", "Congress.gov doesn't list this session yet; its stored votes are recorded as not listed", { congress, session });
    listed = [];
  }
  const listing = new Map(listed.map((l) => [l.rollNumber, l.updateDate]));
  const now = new Date().toISOString();

  for (const vote of stored) {
    const updateDate = listing.get(vote.roll_number);
    if (updateDate === undefined) {
      if (vote.check?.status !== "not_listed") await recordCrossCheck(ctx.sql, vote.id, { status: "not_listed", checked_at: now });
      stats.notListed += 1;
      continue;
    }
    // Votes held back for parse/validation reasons can't be compared position by position.
    const parseProblem = (vote.reason ?? "").split("; ").some((r) => r && !r.startsWith("Congress.gov disagrees"));
    if (parseProblem || (!options.recheckAll && vote.check && vote.check.status !== "not_listed" && vote.check.update_date === updateDate)) {
      stats.skipped += 1;
      continue;
    }
    const item = await get(ctx, `/house-vote/${congress}/${session}/${vote.roll_number}`);
    let diffs: string[];
    if (vote.kind === "election") {
      const choices = await ctx.sql<{ candidate: string }[]>`select candidate from election_votes where vote_id = ${vote.id}`;
      diffs = compareHouseElection(choices.map((c) => c.candidate), item);
    } else {
      const members = await get(ctx, `/house-vote/${congress}/${session}/${vote.roll_number}/members`, { limit: MAX_PAGE_SIZE });
      const positions = await ctx.sql<StoredPosition[]>`
        select bioguide_id, position, party_at_vote from member_votes where vote_id = ${vote.id}`;
      diffs = compareHouseVote(positions, item, members);
    }
    const check: CrossCheck = diffs.length
      ? { status: "mismatch", checked_at: now, update_date: updateDate, detail: diffs.join("; ").slice(0, 800) }
      : { status: "match", checked_at: now, update_date: updateDate };
    await recordCrossCheck(ctx.sql, vote.id, check);
    ctx.changedTags.add(`vote:${vote.id}`);
    stats.checked += 1;
    if (diffs.length) {
      stats.mismatched += 1;
      stats.mismatchedIds.push(vote.id);
      log("warn", "House vote disagrees with Congress.gov", { id: vote.id, diffs });
    } else stats.matched += 1;
  }
  const storedRolls = new Set(stored.map((v) => v.roll_number));
  const onlyOnCongressGov = [...listing.keys()].filter((r) => !storedRolls.has(r));
  if (onlyOnCongressGov.length > 0) {
    log("warn", "Congress.gov lists House votes we don't have", { congress, session, ids: onlyOnCongressGov.slice(0, 20).map((r) => voteId("house", congress, session, r)) });
  }
  if (stats.mismatched || stats.checked) ctx.changedTags.add("votes");
  log("info", "House cross-check done", { congress, session, listed: listing.size, ...stats, onlyOnCongressGov: onlyOnCongressGov.length });
  return stats;
}

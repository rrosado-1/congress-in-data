import type { PeriodRow } from "./bill-view";
import { getSupabase, SYNC_STATUS_TAG } from "./supabase";
import { sortGroups, type CandidateTotal, type ElectionChoice, type PartyTally, type Position } from "./vote-math";

export const PAGE_SIZE = 50;

export interface VoteRow {
  id: string;
  chamber: "house" | "senate";
  congress: number;
  session: number;
  roll_number: number;
  voted_at: string;
  question: string | null;
  title: string | null;
  result: string | null;
  majority_required: string | null;
  bill_id: string | null;
  amendment_ref: string | null;
  nomination_ref: string | null;
  tie_breaker: { by_whom?: string; vote?: string } | null;
  /** For a Speaker election, also the Clerk's totals by candidate ("Present" and "Not Voting" included). */
  official_totals: { yea: number; nay: number; present: number; not_voting: number; candidates?: CandidateTotal[] } | null;
  source_url: string;
}

/**
 * A Speaker election rather than a yea-or-nay roll call. Read from official_totals.candidates,
 * not votes.kind, so the site works whichever of the site and the migration deploys first.
 */
export function isElection(v: Pick<VoteRow, "official_totals">): boolean {
  return Array.isArray(v.official_totals?.candidates);
}

export const VOTE_COLUMNS =
  "id, chamber, congress, session, roll_number, voted_at, question, title, result, majority_required, bill_id, amendment_ref, nomination_ref, tie_breaker, official_totals, source_url";

export type ChamberFilter = "all" | "house" | "senate";
export type NominationFilter = "all" | "only" | "hide";

export interface VoteList {
  votes: VoteRow[];
  total: number;
  tallies: Map<string, PartyTally[]>;
  /** False until the vote_party_tallies view exists (it arrives with the Phase 1 migration). */
  talliesAvailable: boolean;
}

export async function listVotes(congress: number, chamber: ChamberFilter, nominations: NominationFilter, page: number): Promise<VoteList | null> {
  const db = getSupabase(["votes"]);
  if (!db) return null;
  let query = db
    .from("votes")
    .select(VOTE_COLUMNS, { count: "exact" })
    .eq("congress", congress)
    .order("voted_at", { ascending: false })
    .order("roll_number", { ascending: false });
  if (chamber !== "all") query = query.eq("chamber", chamber);
  if (nominations === "only") query = query.not("nomination_ref", "is", null);
  if (nominations === "hide") query = query.is("nomination_ref", null);
  const from = (page - 1) * PAGE_SIZE;
  const { data, count, error } = await query.range(from, from + PAGE_SIZE - 1);
  if (error) throw new Error(`votes list: ${error.message}`);
  const votes = (data ?? []) as VoteRow[];
  const { tallies, available } = await partyTallies(votes.map((v) => v.id));
  return { votes, total: count ?? votes.length, tallies, talliesAvailable: available };
}

/** Party tallies (vote_party_tallies) for these votes; `available` is false until the view exists. */
export async function partyTallies(ids: string[]): Promise<{ tallies: Map<string, PartyTally[]>; available: boolean }> {
  const tallies = new Map<string, PartyTally[]>();
  const db = getSupabase(["votes"]);
  if (!db || ids.length === 0) return { tallies, available: true };
  const { data, error } = await db.from("vote_party_tallies").select("vote_id, caucus, yea, nay, present, not_voting, independents").in("vote_id", ids);
  if (error) return { tallies, available: false };
  for (const row of (data ?? []) as (PartyTally & { vote_id: string })[]) {
    const list = tallies.get(row.vote_id) ?? [];
    list.push(row);
    tallies.set(row.vote_id, list);
  }
  for (const [id, list] of tallies) tallies.set(id, sortGroups(list));
  return { tallies, available: true };
}

export interface MemberPosition {
  bioguide_id: string;
  position: Position;
  raw_position: string;
  party_at_vote: string;
  caucus_at_vote: string;
  state_at_vote: string;
  first_name: string;
  last_name: string;
}

export interface CandidateChoice extends ElectionChoice {
  bioguide_id: string;
  state_at_vote: string;
  first_name: string;
  last_name: string;
}

export interface VoteDetail {
  vote: VoteRow;
  positions: MemberPosition[];
  /** A Speaker election's choices (empty for any other vote). */
  choices: CandidateChoice[];
}

export async function getVote(id: string): Promise<VoteDetail | null | undefined> {
  const db = getSupabase(["votes", `vote:${id}`]);
  if (!db) return undefined;
  const { data: vote, error } = await db.from("votes").select(VOTE_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw new Error(`vote ${id}: ${error.message}`);
  if (!vote) return null;
  if (isElection(vote as VoteRow)) return { vote: vote as VoteRow, positions: [], choices: await electionChoices(db, id) };
  const { data, error: mvError } = await db
    .from("member_votes")
    .select("bioguide_id, position, raw_position, party_at_vote, caucus_at_vote, state_at_vote, members(first_name, last_name)")
    .eq("vote_id", id)
    .limit(500);
  if (mvError) throw new Error(`vote ${id} positions: ${mvError.message}`);
  type Row = Omit<MemberPosition, "first_name" | "last_name"> & { members: { first_name: string; last_name: string } | null };
  const positions = ((data ?? []) as unknown as Row[]).map(({ members, ...rest }) => ({
    ...rest,
    first_name: members?.first_name ?? "",
    last_name: members?.last_name ?? rest.bioguide_id,
  }));
  return { vote: vote as VoteRow, positions, choices: [] };
}

async function electionChoices(db: NonNullable<ReturnType<typeof getSupabase>>, id: string): Promise<CandidateChoice[]> {
  const { data, error } = await db
    .from("election_votes")
    .select("bioguide_id, candidate, party_at_vote, caucus_at_vote, state_at_vote, members(first_name, last_name)")
    .eq("vote_id", id)
    .limit(500);
  if (error) throw new Error(`vote ${id} choices: ${error.message}`);
  type Row = Omit<CandidateChoice, "first_name" | "last_name"> & { members: { first_name: string; last_name: string } | null };
  return ((data ?? []) as unknown as Row[]).map(({ members, ...rest }) => ({
    ...rest,
    first_name: members?.first_name ?? "",
    last_name: members?.last_name ?? rest.bioguide_id,
  }));
}

export interface MemberSummary {
  bioguide_id: string;
  full_name: string;
  first_name: string;
  last_name: string;
  /** A bill sync's placeholder for a member congress-legislators doesn't list yet. */
  is_stub?: boolean | null;
  terms: { chamber: string; state: string; district: number | null; party: string; caucus: string | null; start_date: string; end_date: string | null }[];
  /**
   * Dated party periods from congress-legislators: one per term, or the term's own dated
   * affiliations when it lists them (a switch mid-term). Every member the sync loads has at least one.
   */
  party_periods?: PeriodRow[] | null;
}

export interface MemberVote {
  position: Position;
  party_at_vote: string;
  caucus_at_vote: string;
  vote: Pick<VoteRow, "id" | "chamber" | "roll_number" | "voted_at" | "question" | "title" | "result" | "nomination_ref" | "bill_id">;
}

export async function getMember(bioguide: string): Promise<{ member: MemberSummary; votes: MemberVote[] } | null | undefined> {
  const db = getSupabase(["members", "votes"]);
  if (!db) return undefined;
  const { data: member, error } = await db
    .from("members")
    .select("bioguide_id, full_name, first_name, last_name, is_stub, terms(chamber, state, district, party, caucus, start_date, end_date), party_periods(start_date, end_date, party, caucus)")
    .eq("bioguide_id", bioguide)
    .maybeSingle();
  if (error) throw new Error(`member ${bioguide}: ${error.message}`);
  if (!member) return null;
  const { data, error: vError } = await db
    .from("votes")
    .select("id, chamber, roll_number, voted_at, question, title, result, nomination_ref, bill_id, member_votes!inner(position, party_at_vote, caucus_at_vote)")
    .eq("member_votes.bioguide_id", bioguide)
    .order("voted_at", { ascending: false })
    .order("roll_number", { ascending: false })
    .limit(50);
  if (vError) throw new Error(`member ${bioguide} votes: ${vError.message}`);
  type Row = MemberVote["vote"] & { member_votes: Omit<MemberVote, "vote">[] };
  const votes = ((data ?? []) as unknown as Row[]).flatMap(({ member_votes, ...vote }) =>
    member_votes.slice(0, 1).map((mv) => ({ ...mv, vote })),
  );
  const m = member as unknown as MemberSummary;
  m.terms.sort((a, b) => b.start_date.localeCompare(a.start_date));
  return { member: m, votes };
}

/**
 * When the last sync finished, for the freshness stamp. Cached under its own tag, which the sync
 * revalidates after every run, so the stamp moves even when no votes changed.
 */
export async function lastSynced(): Promise<string | null> {
  const db = getSupabase([SYNC_STATUS_TAG]);
  if (!db) return null;
  const { data } = await db
    .from("sync_runs")
    .select("finished_at")
    .in("status", ["succeeded", "partial"])
    .not("finished_at", "is", null)
    .order("finished_at", { ascending: false })
    .limit(1);
  return (data?.[0] as { finished_at: string } | undefined)?.finished_at ?? null;
}

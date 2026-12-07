import { measureName } from "./format";
import type { PeriodRow } from "./bill-view";
import { PARTY_STATS_TAG, statsNotReady } from "./party-stats";
import { getSupabase, SYNC_STATUS_TAG } from "./supabase";
import { sortGroups, type CandidateTotal, type ElectionChoice, type PartyTally, type Position } from "./vote-math";
import { DEFAULT_TAG_SETTINGS, VOTE_TAG_COLUMNS, type TagSettings, type VoteTagDef, type VoteTagRow } from "./vote-tags";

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
  tags: Map<string, VoteTagRow>;
  /** False until the vote_tags view exists (it arrives with the vote tags migration). */
  tagsAvailable: boolean;
  /** Bill names for the votes' headings (billTitles). */
  names: Map<string, string>;
  /** Bill titles, for the full text behind a heading that only gives a bill's number (billTitles). */
  titles: Map<string, string>;
}

export async function listVotes(
  congress: number,
  chamber: ChamberFilter,
  nominations: NominationFilter,
  page: number,
  tag: VoteTagDef | null = null,
): Promise<VoteList | null> {
  // vote_tags reads the party statistics views, so a tag-filtered list also follows their refresh.
  const db = getSupabase(tag ? ["votes", PARTY_STATS_TAG] : ["votes"]);
  if (!db) return null;
  const from = (page - 1) * PAGE_SIZE;
  let votes: VoteRow[];
  let total: number;
  if (tag) {
    // Filtered by a tag: page through vote_tags (in the list's order), then read those votes.
    let query = db
      .from("vote_tags")
      .select("vote_id", { count: "exact" })
      .eq("congress", congress)
      .eq(tag.key, true)
      .order("voted_at", { ascending: false })
      .order("roll_number", { ascending: false });
    if (chamber !== "all") query = query.eq("chamber", chamber);
    if (nominations === "only") query = query.eq("nomination", true);
    if (nominations === "hide") query = query.eq("nomination", false);
    const { data, count, error } = await query.range(from, from + PAGE_SIZE - 1);
    if (error) {
      // Not there yet (the migration isn't applied): say so. A page past the end (PGRST103) is
      // just empty. Anything else is a real failure.
      if (statsNotReady(error) || error.code === "PGRST103") {
        return { votes: [], total: 0, tallies: new Map(), talliesAvailable: true, tags: new Map(), tagsAvailable: error.code === "PGRST103", names: new Map(), titles: new Map() };
      }
      throw new Error(`votes list (tag ${tag.slug}): ${error.message}`);
    }
    const ids = ((data ?? []) as { vote_id: string }[]).map((r) => r.vote_id);
    total = count ?? ids.length;
    votes = [];
    if (ids.length > 0) {
      const { data: rows, error: vError } = await db.from("votes").select(VOTE_COLUMNS).in("id", ids);
      if (vError) throw new Error(`votes list: ${vError.message}`);
      const byId = new Map(((rows ?? []) as VoteRow[]).map((v) => [v.id, v]));
      votes = ids.flatMap((id) => byId.get(id) ?? []);
    }
  } else {
    let query = db
      .from("votes")
      .select(VOTE_COLUMNS, { count: "exact" })
      .eq("congress", congress)
      .order("voted_at", { ascending: false })
      .order("roll_number", { ascending: false });
    if (chamber !== "all") query = query.eq("chamber", chamber);
    if (nominations === "only") query = query.not("nomination_ref", "is", null);
    if (nominations === "hide") query = query.is("nomination_ref", null);
    const { data, count, error } = await query.range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`votes list: ${error.message}`);
    votes = (data ?? []) as VoteRow[];
    total = count ?? votes.length;
  }
  const ids = votes.map((v) => v.id);
  const [{ tallies, available }, tagged, { names, titles }] = await Promise.all([partyTallies(ids), voteTags(ids), billTitles(votes.map((v) => v.bill_id))]);
  return { votes, total, tallies, talliesAvailable: available, tags: tagged.tags, tagsAvailable: tagged.available, names, titles };
}

/**
 * Tags (vote_tags) for these votes; `available` is false until the view exists. Cached under the
 * party statistics tag too, since the view is built on vote_party_sides, which the sync refreshes
 * after it stores votes.
 */
export async function voteTags(ids: string[]): Promise<{ tags: Map<string, VoteTagRow>; available: boolean }> {
  const tags = new Map<string, VoteTagRow>();
  const db = getSupabase(["votes", PARTY_STATS_TAG]);
  if (!db || ids.length === 0) return { tags, available: true };
  const { data, error } = await db.from("vote_tags").select(VOTE_TAG_COLUMNS).in("vote_id", ids);
  if (error) {
    if (statsNotReady(error)) return { tags, available: false };
    throw new Error(`vote tags: ${error.message}`);
  }
  for (const row of (data ?? []) as VoteTagRow[]) tags.set(row.vote_id, row);
  return { tags, available: true };
}

/** The margins the tags use (vote_tag_settings), or the defaults until the table exists. */
export async function tagSettings(): Promise<TagSettings> {
  const db = getSupabase(["votes"]);
  if (!db) return DEFAULT_TAG_SETTINGS;
  const { data, error } = await db.from("vote_tag_settings").select("close_max_switch_house, close_max_switch_senate, lopsided_share").maybeSingle();
  if (error || !data) return DEFAULT_TAG_SETTINGS;
  const s = data as TagSettings;
  return { close_max_switch_house: Number(s.close_max_switch_house), close_max_switch_senate: Number(s.close_max_switch_senate), lopsided_share: Number(s.lopsided_share) };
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

/** What a vote's pass line needs: its required majority, published result and any Vice President tie-break. */
export interface VoteRule {
  majority_required: string | null;
  result: string | null;
  tie_breaker: unknown;
}

/** Each vote's rule, for the pass line on its tally bar. */
export async function voteRules(ids: string[]): Promise<Map<string, VoteRule>> {
  const rules = new Map<string, VoteRule>();
  const db = getSupabase(["votes"]);
  if (!db || ids.length === 0) return rules;
  const { data, error } = await db.from("votes").select("id, majority_required, result, tie_breaker").in("id", ids);
  if (error) return rules;
  for (const row of (data ?? []) as ({ id: string } & VoteRule)[]) {
    rules.set(row.id, { majority_required: row.majority_required, result: row.result, tie_breaker: row.tie_breaker });
  }
  return rules;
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
  /** Congress.gov's photo link and its credit line (lib/member-photo.ts). */
  depiction_url?: string | null;
  depiction_credit?: string | null;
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

/** How many of a member's newest roll call votes their page loads. */
export const MEMBER_VOTES_SHOWN = 50;

export async function getMember(bioguide: string): Promise<{ member: MemberSummary; votes: MemberVote[] } | null | undefined> {
  const db = getSupabase(["members", "votes"]);
  if (!db) return undefined;
  const read = (photoColumns: string) =>
    db
      .from("members")
      .select(`bioguide_id, full_name, first_name, last_name, is_stub, ${photoColumns}terms(chamber, state, district, party, caucus, start_date, end_date), party_periods(start_date, end_date, party, caucus)`)
      .eq("bioguide_id", bioguide)
      .maybeSingle();
  let { data: member, error } = await read("depiction_url, depiction_credit, ");
  // The photo credit's column (migration 20261218000000) may not be there yet for a minute after a
  // deploy: read without it, and the photo is credited to Congress.gov until it is.
  const missingColumn = (e: typeof error) => e?.code === "42703" || e?.code === "PGRST204";
  if (missingColumn(error)) ({ data: member, error } = await read("depiction_url, "));
  if (missingColumn(error)) ({ data: member, error } = await read(""));
  if (error) throw new Error(`member ${bioguide}: ${error.message}`);
  if (!member) return null;
  const { data, error: vError } = await db
    .from("votes")
    .select("id, chamber, roll_number, voted_at, question, title, result, nomination_ref, bill_id, member_votes!inner(position, party_at_vote, caucus_at_vote)")
    .eq("member_votes.bioguide_id", bioguide)
    .order("voted_at", { ascending: false })
    .order("roll_number", { ascending: false })
    .limit(MEMBER_VOTES_SHOWN);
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

/** Bills' titles as stored, and their names where a title reads as one, for vote headings. */
export interface BillTitles {
  /** Names ("Laken Riley Act"); bills whose title is a description are left out. */
  names: Map<string, string>;
  /** Every title, names and descriptions alike, for the full text behind a short heading. */
  titles: Map<string, string>;
}

/**
 * Titles of these bills: their names, for vote headings whose own title is only a number ("H.R.
 * 2347, as Amended"), and the full titles, for showing behind a heading that only gives the number.
 * Cached with the bills.
 */
export async function billTitles(ids: readonly (string | null | undefined)[]): Promise<BillTitles> {
  const out: BillTitles = { names: new Map(), titles: new Map() };
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return out;
  const db = getSupabase(["bills"]);
  if (!db) return out;
  for (let i = 0; i < wanted.length; i += 100) {
    const { data, error } = await db.from("bills").select("id, title").in("id", wanted.slice(i, i + 100));
    // The titles only improve a heading; without them the vote's own title is shown.
    if (error) return out;
    for (const b of (data ?? []) as { id: string; title: string | null }[]) {
      const title = (b.title ?? "").trim();
      if (title) out.titles.set(b.id, title);
      const name = measureName(b.title);
      if (name) out.names.set(b.id, name);
    }
  }
  return out;
}

/** Names of these bills ("Laken Riley Act"), for vote headings whose own title is only a number. */
export async function billNames(ids: readonly (string | null | undefined)[]): Promise<Map<string, string>> {
  return (await billTitles(ids)).names;
}

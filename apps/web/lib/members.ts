/**
 * Reads for the members list and the member page's statistics and bills. Cached by Next.js under
 * the tags the sync revalidates: "members" (congress-legislators), "party-stats" (after it
 * refreshes the party statistics views), "votes" and "bills".
 *
 * Supabase's API returns at most 1,000 rows a request (its max rows) without failing, so every
 * read that could reach that is paged (readAll) and checked against its exact count.
 */
import type { PostgrestError } from "@supabase/supabase-js";
import { schemaNotReady } from "./bills";
import { congressSpan, type MemberWithTerms, type MissedRow, type UnityRow } from "./member-stats";
import type { SimilarityRow } from "./member-similarity";
import { PARTY_STATS_TAG } from "./party-stats";
import { getSupabase } from "./supabase";
import type { VoteRow } from "./votes";

/** Rows a request asks for: the API's max rows. */
export const READ_PAGE_SIZE = 1000;
/** Pages read at most by default, far above any Congress (about 560 members). */
const MAX_PAGES = 20;

type Db = NonNullable<ReturnType<typeof getSupabase>>;
export type Page<T> = PromiseLike<{ data: T[] | null; error: PostgrestError | null; count?: number | null }>;

/**
 * Every row of a read. `page(from, to)` must order by a unique key, so pages don't overlap, and
 * should ask for { count: "exact" }: pages are read until the rows add up to that count (or a page
 * comes back empty), so a server that returns fewer rows a request than asked (its max rows) can't
 * cut the list short. Without a count, a page shorter than asked for is taken as the last.
 * `capped` is true if `maxPages` pages (default MAX_PAGES) didn't reach the end.
 */
export async function readAll<T>(
  page: (from: number, to: number) => Page<T>,
  maxPages: number = MAX_PAGES,
): Promise<{ data: T[]; error: PostgrestError | null; capped: boolean }> {
  const rows: T[] = [];
  for (let i = 0; i < maxPages; i++) {
    const { data, error, count } = await page(rows.length, rows.length + READ_PAGE_SIZE - 1);
    if (error) return { data: rows, error, capped: false };
    const got = data ?? [];
    rows.push(...got);
    if (got.length === 0) return { data: rows, error: null, capped: false };
    if (typeof count === "number" ? rows.length >= count : got.length < READ_PAGE_SIZE) return { data: rows, error: null, capped: false };
  }
  return { data: rows, error: null, capped: true };
}

/**
 * Errors meaning the statistics aren't there yet rather than broken: a view that doesn't exist
 * (the migration isn't applied, or the API hasn't reloaded its schema) or has never been filled
 * (55000: "materialized view ... has not been populated").
 */
export function statsNotReady(error: Pick<PostgrestError, "code" | "message"> | null | undefined): boolean {
  if (!error) return false;
  return ["42P01", "PGRST205", "55000"].includes(error.code) || /has not been populated/i.test(error.message ?? "");
}

const UNITY_COLUMNS = "congress, chamber, bioguide_id, caucus, nomination, unity_votes, with_party, against_party, present, not_voting, independent, last_voted_at";
const MISSED_COLUMNS =
  "congress, chamber, bioguide_id, roll_calls, yea, nay, present, not_voting, nomination_roll_calls, nomination_not_voting, first_voted_at, last_voted_at, independent, span_roll_calls, unlisted_roll_calls, coverage";
const TERM_COLUMNS = "chamber, state, district, party, caucus, start_date, end_date";
const MEMBER_COLUMNS = `bioguide_id, first_name, last_name, full_name, is_stub, depiction_url, terms(${TERM_COLUMNS}), party_periods(start_date, end_date, party, caucus)`;

export type Stats<T> = { state: "ok"; rows: T[] } | { state: "not_ready" };

export interface CongressMembers {
  members: MemberWithTerms[];
  unity: Stats<UnityRow>;
  missed: Stats<MissedRow>;
  /** True if some read stopped at MAX_PAGES pages (it never should). */
  capped: boolean;
}

/**
 * Every member with a term in the Congress (only those terms embedded), their party periods, and
 * the Congress's unity and missed-vote rows. Members the statistics name but no term in the
 * Congress covers are read apart, with all their terms, so buildMemberRows can tell the lag case
 * (a stub or no terms yet: listed) from a former member a roll call still lists (left out).
 */
export async function listCongressMembers(congress: number): Promise<CongressMembers | null> {
  const members = getSupabase(["members"]);
  const stats = getSupabase([PARTY_STATS_TAG]);
  if (!members || !stats) return null;
  const { start, end } = congressSpan(congress);
  const [people, unity, missed] = await Promise.all([
    readAll<MemberWithTerms>((from, to) =>
      members
        .from("members")
        .select(MEMBER_COLUMNS.replace("terms(", "terms!inner("), { count: "exact" })
        .lt("terms.start_date", end)
        .or(`end_date.is.null,end_date.gt.${start}`, { referencedTable: "terms" })
        .order("bioguide_id")
        .range(from, to) as unknown as Page<MemberWithTerms>,
    ),
    readAll<UnityRow>((from, to) =>
      stats
        .from("member_unity")
        .select(UNITY_COLUMNS, { count: "exact" })
        .eq("congress", congress)
        .order("bioguide_id")
        .order("chamber")
        .order("caucus")
        .order("nomination")
        .range(from, to) as unknown as Page<UnityRow>,
    ),
    readAll<MissedRow>((from, to) =>
      stats
        .from("member_missed_votes")
        .select(MISSED_COLUMNS, { count: "exact" })
        .eq("congress", congress)
        .order("bioguide_id")
        .order("chamber")
        .range(from, to) as unknown as Page<MissedRow>,
    ),
  ]);
  if (people.error) throw new Error(`members of the ${congress}th Congress: ${people.error.message}`);
  const unityStats = statsResult(unity, "member unity");
  const missedStats = statsResult(missed, "missed votes");
  const known = new Set(people.data.map((m) => m.bioguide_id));
  const extra = new Set<string>();
  for (const s of [unityStats, missedStats]) if (s.state === "ok") for (const r of s.rows) if (!known.has(r.bioguide_id)) extra.add(r.bioguide_id);
  const others = await membersById(members, [...extra]);
  return {
    members: [...people.data, ...others],
    unity: unityStats,
    missed: missedStats,
    capped: people.capped || unity.capped || missed.capped,
  };
}

function statsResult<T>(r: { data: T[]; error: PostgrestError | null }, what: string): Stats<T> {
  if (statsNotReady(r.error)) return { state: "not_ready" };
  if (r.error) throw new Error(`${what}: ${r.error.message}`);
  return { state: "ok", rows: r.data };
}

/** Members by ID with all their terms, 100 IDs a request (an ID list goes in the address). */
export async function membersById(db: Db, ids: string[]): Promise<MemberWithTerms[]> {
  const out: MemberWithTerms[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db.from("members").select(MEMBER_COLUMNS).in("bioguide_id", ids.slice(i, i + 100));
    if (error) throw new Error(`members: ${error.message}`);
    out.push(...((data ?? []) as unknown as MemberWithTerms[]));
  }
  return out;
}

// ---------------------------------------------------------------------------
// One member.
// ---------------------------------------------------------------------------

export interface Defection {
  vote_id: string;
  congress: number;
  chamber: "house" | "senate";
  voted_at: string;
  nomination: boolean;
  caucus: string;
  party_at_vote: string;
  position: "yea" | "nay";
  party_side: "yea" | "nay";
}

export type DefectionVote = Defection & { vote: Pick<VoteRow, "id" | "roll_number" | "question" | "title" | "result" | "bill_id" | "nomination_ref"> | null };

export interface MemberStats {
  state: "ok";
  /** All of the member's member_unity rows, every Congress and chamber. */
  unity: UnityRow[];
  missed: MissedRow[];
  /** Their votes against the party among `markVoteIds` (the recent votes shown), by vote ID; nominations only when counted. */
  marked: Map<string, Defection>;
  /** Their latest votes against the party, newest first, with the vote. */
  latest: DefectionVote[];
}

/** How many of the latest votes against the party the member page lists. */
export const LATEST_DEFECTIONS = 10;

/**
 * The newest `limit` of a member's votes against the party: by time, and within a minute (voted_at
 * is to the minute) by vote_party_sides.roll_order, as /parties orders roll calls; vote_id last.
 */
export function newestDefections<T extends Pick<Defection, "vote_id" | "voted_at">>(rows: readonly T[], rollOrder: ReadonlyMap<string, number>, limit: number): T[] {
  const time = (d: T) => Date.parse(d.voted_at);
  const order = (d: T) => rollOrder.get(d.vote_id) ?? -1;
  return [...new Map(rows.map((d) => [d.vote_id, d])).values()]
    .sort((a, b) => time(b) - time(a) || order(b) - order(a) || (a.vote_id < b.vote_id ? 1 : a.vote_id > b.vote_id ? -1 : 0))
    .slice(0, limit);
}

export async function getMemberStats(bioguide: string, markVoteIds: string[], includeNominations: boolean): Promise<MemberStats | { state: "not_ready" } | null> {
  const db = getSupabase([PARTY_STATS_TAG]);
  if (!db) return null;
  const columns = "vote_id, congress, chamber, voted_at, nomination, caucus, party_at_vote, position, party_side";
  const defections = () => {
    const q = db.from("party_defections").select(columns).eq("bioguide_id", bioguide);
    return includeNominations ? q : q.eq("nomination", false);
  };
  let markedQuery = db.from("party_defections").select(columns).eq("bioguide_id", bioguide).in("vote_id", markVoteIds);
  if (!includeNominations) markedQuery = markedQuery.eq("nomination", false);
  const [unity, missed, marked, latest] = await Promise.all([
    db.from("member_unity").select(UNITY_COLUMNS).eq("bioguide_id", bioguide).limit(READ_PAGE_SIZE),
    db.from("member_missed_votes").select(MISSED_COLUMNS).eq("bioguide_id", bioguide).limit(READ_PAGE_SIZE),
    markVoteIds.length ? markedQuery : Promise.resolve({ data: [], error: null }),
    defections().order("voted_at", { ascending: false }).order("vote_id", { ascending: false }).limit(LATEST_DEFECTIONS),
  ]);
  for (const r of [unity, missed, marked, latest]) if (statsNotReady(r.error)) return { state: "not_ready" };
  for (const [what, r] of [["unity", unity], ["missed votes", missed], ["votes against the party", marked], ["latest votes against the party", latest]] as const) {
    if (r.error) throw new Error(`member ${bioguide} ${what}: ${r.error.message}`);
  }
  // voted_at is to the minute: when the last one read shares its minute with others, read those
  // too, then put them all in roll call order (roll_order) and keep the newest.
  let candidates = (latest.data ?? []) as Defection[];
  const cutoff = candidates.length >= LATEST_DEFECTIONS ? candidates.at(-1)!.voted_at : null;
  if (cutoff) {
    const same = await defections().eq("voted_at", cutoff).order("vote_id").limit(READ_PAGE_SIZE);
    if (same.error) throw new Error(`member ${bioguide} latest votes against the party: ${same.error.message}`);
    candidates = [...candidates, ...((same.data ?? []) as Defection[])];
  }
  const rollOrder = await rollOrders(db, candidates.map((d) => d.vote_id));
  const latestRows = newestDefections(candidates, rollOrder, LATEST_DEFECTIONS);
  const votes = await votesById(latestRows.map((d) => d.vote_id));
  return {
    state: "ok",
    unity: (unity.data ?? []) as UnityRow[],
    missed: (missed.data ?? []) as MissedRow[],
    marked: new Map(((marked.data ?? []) as Defection[]).map((d) => [d.vote_id, d])),
    latest: latestRows.map((d) => ({ ...d, vote: votes.get(d.vote_id) ?? null })),
  };
}

/** vote_party_sides.roll_order of these roll calls, 100 IDs a request. */
async function rollOrders(db: Db, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 100) {
    const { data, error } = await db.from("vote_party_sides").select("vote_id, roll_order").in("vote_id", unique.slice(i, i + 100));
    if (error) throw new Error(`roll call order: ${error.message}`);
    for (const r of (data ?? []) as { vote_id: string; roll_order: number }[]) out.set(r.vote_id, r.roll_order);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Vote similarity.
// ---------------------------------------------------------------------------

const SIMILARITY_COLUMNS =
  "congress, chamber, bioguide_id, nomination, list, rank, other_bioguide_id, other_party, other_caucus, other_independent, shared_votes, agreed_votes, compared";

export type MemberSimilarity = { state: "ok"; rows: SimilarityRow[]; others: Map<string, MemberWithTerms> } | { state: "not_ready" };

/**
 * A member's rows in member_similarity (every Congress and chamber, with and without nominations:
 * 20 a Congress and chamber at most) and the members they name, with their terms for the labels.
 */
export async function getMemberSimilarity(bioguide: string): Promise<MemberSimilarity | null> {
  const db = getSupabase([PARTY_STATS_TAG]);
  const people = getSupabase(["members"]);
  if (!db || !people) return null;
  const { data, error } = await db
    .from("member_similarity")
    .select(SIMILARITY_COLUMNS)
    .eq("bioguide_id", bioguide)
    .order("congress", { ascending: false })
    .order("chamber")
    .order("nomination")
    .order("list")
    .order("rank")
    .limit(READ_PAGE_SIZE);
  if (statsNotReady(error)) return { state: "not_ready" };
  if (error) throw new Error(`member ${bioguide} vote similarity: ${error.message}`);
  const rows = (data ?? []) as SimilarityRow[];
  const others = await membersById(people, [...new Set(rows.map((r) => r.other_bioguide_id))]);
  return { state: "ok", rows, others: new Map(others.map((m) => [m.bioguide_id, m])) };
}

async function votesById(ids: string[]): Promise<Map<string, NonNullable<DefectionVote["vote"]>>> {
  const out = new Map<string, NonNullable<DefectionVote["vote"]>>();
  const db = getSupabase(["votes"]);
  if (!db || ids.length === 0) return out;
  const { data, error } = await db.from("votes").select("id, roll_number, question, title, result, bill_id, nomination_ref").in("id", ids);
  if (error) throw new Error(`votes: ${error.message}`);
  for (const v of (data ?? []) as NonNullable<DefectionVote["vote"]>[]) out.set(v.id, v);
  return out;
}

// ---------------------------------------------------------------------------
// Bills.
// ---------------------------------------------------------------------------

export interface SponsoredBill {
  id: string;
  congress: number;
  bill_type: string;
  number: number;
  title: string | null;
  introduced_date: string | null;
  status_stage: string | null;
  status_detail: string | null;
  status_date: string | null;
}

export type MemberBills =
  | {
      state: "ok";
      sponsored: SponsoredBill[];
      sponsoredTotal: number;
      /** Bills they cosponsor now (withdrawn cosponsorships aren't counted). */
      cosponsored: number;
    }
  | { state: "not_ready" };

/** The sponsored bills the member page lists, newest first. */
export const SPONSORED_SHOWN = 100;

export async function getMemberBills(bioguide: string): Promise<MemberBills | null> {
  const db = getSupabase(["bills", "members"]);
  if (!db) return null;
  const [sponsored, cosponsored] = await Promise.all([
    db
      .from("bills")
      .select("id, congress, bill_type, number, title, introduced_date, status_stage, status_detail, status_date", { count: "exact" })
      .eq("sponsor_id", bioguide)
      .order("introduced_date", { ascending: false, nullsFirst: false })
      .order("congress", { ascending: false })
      .order("number", { ascending: false })
      .order("bill_type", { ascending: true })
      .limit(SPONSORED_SHOWN),
    db.from("bill_cosponsors").select("bill_id", { count: "exact", head: true }).eq("bioguide_id", bioguide).is("withdrawn_date", null),
  ]);
  if (schemaNotReady(sponsored.error) || schemaNotReady(cosponsored.error)) return { state: "not_ready" };
  if (sponsored.error) throw new Error(`member ${bioguide} bills: ${sponsored.error.message}`);
  if (cosponsored.error) throw new Error(`member ${bioguide} cosponsored bills: ${cosponsored.error.message}`);
  const rows = (sponsored.data ?? []) as SponsoredBill[];
  return { state: "ok", sponsored: rows, sponsoredTotal: sponsored.count ?? rows.length, cosponsored: cosponsored.count ?? 0 };
}

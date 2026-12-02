/**
 * Reads for the /parties page from the party statistics views
 * (supabase/migrations/20261209000000_party_stats.sql). The sync refreshes the views after runs
 * that change votes and then revalidates the `party-stats` tag; reads are cached under it and
 * under `votes`.
 */
import type { PostgrestError } from "@supabase/supabase-js";
import {
  CHAMBERS,
  groupDefections,
  topDefectors,
  type Chamber,
  type Defector,
  type DefectionRow,
  type DefectionVote,
  type SidesRow,
  type SummaryRow,
  type UnityRow,
} from "./party-view";
import { getSupabase } from "./supabase";

export const PARTY_STATS_TAG = "party-stats";

/** Rows PostgREST returns per request at most (Supabase's default max-rows). Longer reads are paged. */
export const MAX_ROWS = 1000;
/** Pages read before giving up: far above any Congress (member_unity has about 650 rows a Congress). */
const MAX_PAGES = 20;

/** Recent party unity votes and bipartisan votes shown per chamber. */
export const RECENT_VOTES = 5;
/** Roll calls shown per chamber under the latest votes against the party. */
export const DEFECTION_VOTES = 5;
/** Members listed per chamber as most often voting against their party. */
export const LEADERS = 10;
/** Rows of party_defections read for them; a roll call whose rows run past this says how many more. */
const DEFECTION_ROWS = 60;

const SIDES_COLUMNS =
  "vote_id, chamber, roll_number, voted_at, nomination, alignment, d_yea, d_nay, d_present, d_not_voting, r_yea, r_nay, r_present, r_not_voting, other_yea, other_nay, other_present, other_not_voting, d_side, r_side";

/**
 * Errors meaning the statistics aren't there yet rather than broken: a view doesn't exist (the
 * migration isn't applied, or PostgREST hasn't reloaded its schema) or has never been filled.
 */
export function statsNotReady(error: Pick<PostgrestError, "code" | "message"> | null): boolean {
  if (!error) return false;
  return ["42P01", "PGRST205", "55000"].includes(error.code) || /has not been populated/i.test(error.message ?? "");
}

class NotReady extends Error {}

type Result<T> = { data: T[] | null; error: Pick<PostgrestError, "code" | "message"> | null; count?: number | null };

/** One read, or NotReady when the views aren't there yet. */
async function one<T>(label: string, query: PromiseLike<Result<T>>): Promise<T[]> {
  const { data, error } = await query;
  if (statsNotReady(error)) throw new NotReady(label);
  if (error) throw new Error(`${label}: ${error.message}`);
  return data ?? [];
}

/**
 * Every row of a read, a page at a time, so PostgREST's cap of MAX_ROWS rows per request never
 * cuts a list short without notice. `page(from, to)` must order by a unique key and ask for an
 * exact count; the read fails rather than return fewer rows than the count.
 */
export async function readAll<T>(label: string, page: (from: number, to: number) => PromiseLike<Result<T>>): Promise<T[]> {
  const rows: T[] = [];
  for (let n = 0; n < MAX_PAGES; n++) {
    const { data, error, count } = await page(rows.length, rows.length + MAX_ROWS - 1);
    if (statsNotReady(error)) throw new NotReady(label);
    if (error) throw new Error(`${label}: ${error.message}`);
    const got = data ?? [];
    rows.push(...got);
    const total = count ?? null;
    if (total === null) throw new Error(`${label}: no row count`);
    if (rows.length >= total) return rows;
    if (got.length === 0) throw new Error(`${label}: read ${rows.length} of ${total} rows`);
  }
  throw new Error(`${label}: more than ${MAX_PAGES * MAX_ROWS} rows`);
}

export interface VoteInfo {
  id: string;
  chamber: Chamber;
  roll_number: number;
  voted_at: string;
  question: string | null;
  title: string | null;
  result: string | null;
  bill_id: string | null;
  nomination_ref: string | null;
}

export interface MemberInfo {
  bioguide_id: string;
  first_name: string;
  last_name: string;
  terms: { chamber: string; state: string; party: string; start_date: string }[];
}

export interface ChamberStats {
  /** The members who most often voted against their party (from member_unity). */
  leaders: Defector[];
  recentUnity: SidesRow[];
  recentBipartisan: SidesRow[];
  defections: DefectionVote[];
  /** The roll calls under `defections`, for how many voted against their party on each. */
  defectionSides: Map<string, SidesRow>;
}

export type PartiesData =
  | {
      state: "ok";
      summary: SummaryRow[];
      unity: UnityRow[];
      chambers: Record<Chamber, ChamberStats>;
      votes: Map<string, VoteInfo>;
      members: Map<string, MemberInfo>;
    }
  | { state: "not_ready" };

/** The /parties page's figures for one Congress; null until the database is connected. */
export async function loadParties(congress: number, nominations: boolean): Promise<PartiesData | null> {
  const db = getSupabase([PARTY_STATS_TAG, "votes"]);
  if (!db) return null;
  try {
    const summaryQ = one<SummaryRow>(
      "party_vote_summary",
      db
        .from("party_vote_summary")
        .select("congress, chamber, nomination, roll_calls, party_unity_votes, bipartisan_votes, neither_votes")
        .eq("congress", congress)
        .order("chamber")
        .order("nomination")
        .limit(MAX_ROWS),
    );
    const unityQ = readAll<UnityRow>("member_unity", (from, to) => {
      let q = db
        .from("member_unity")
        .select("chamber, bioguide_id, caucus, nomination, unity_votes, with_party, against_party, present, not_voting, independent", { count: "exact" })
        .eq("congress", congress);
      if (!nominations) q = q.eq("nomination", false);
      return q.order("chamber").order("bioguide_id").order("caucus").order("nomination").range(from, to);
    });
    const recent = (chamber: Chamber, alignment: "party_unity" | "bipartisan") => {
      let q = db.from("vote_party_sides").select(SIDES_COLUMNS).eq("congress", congress).eq("chamber", chamber).eq("alignment", alignment);
      if (!nominations) q = q.eq("nomination", false);
      return one<SidesRow>("vote_party_sides", q.order("voted_at", { ascending: false }).order("vote_id", { ascending: false }).limit(RECENT_VOTES));
    };
    const defections = (chamber: Chamber) => {
      let q = db
        .from("party_defections")
        .select("vote_id, bioguide_id, chamber, voted_at, nomination, caucus, party_at_vote, position, party_side")
        .eq("congress", congress)
        .eq("chamber", chamber);
      if (!nominations) q = q.eq("nomination", false);
      return one<DefectionRow>(
        "party_defections",
        q.order("voted_at", { ascending: false }).order("vote_id", { ascending: false }).order("bioguide_id").limit(DEFECTION_ROWS),
      );
    };
    const [summary, unity, hu, hb, hd, su, sb, sd] = await Promise.all([
      summaryQ,
      unityQ,
      recent("house", "party_unity"),
      recent("house", "bipartisan"),
      defections("house"),
      recent("senate", "party_unity"),
      recent("senate", "bipartisan"),
      defections("senate"),
    ]);
    const grouped = { house: groupDefections(hd, DEFECTION_VOTES), senate: groupDefections(sd, DEFECTION_VOTES) };
    const defectionIds = CHAMBERS.flatMap((c) => grouped[c].map((g) => g.vote_id));
    const sides = defectionIds.length
      ? await one<SidesRow>("vote_party_sides", db.from("vote_party_sides").select(SIDES_COLUMNS).in("vote_id", defectionIds).limit(MAX_ROWS))
      : [];
    const sidesById = new Map(sides.map((s) => [s.vote_id, s]));
    const chambers: Record<Chamber, ChamberStats> = {
      house: { leaders: topDefectors(unity, "house", nominations, LEADERS), recentUnity: hu, recentBipartisan: hb, defections: grouped.house, defectionSides: sidesById },
      senate: { leaders: topDefectors(unity, "senate", nominations, LEADERS), recentUnity: su, recentBipartisan: sb, defections: grouped.senate, defectionSides: sidesById },
    };

    const voteIds = [...new Set([...hu, ...hb, ...su, ...sb].map((s) => s.vote_id).concat(defectionIds))];
    const leaders = CHAMBERS.flatMap((c) => chambers[c].leaders.map((l) => l.bioguide_id));
    const defectors = CHAMBERS.flatMap((c) => grouped[c].flatMap((g) => g.rows.map((r) => r.bioguide_id)));
    const [votes, members] = await Promise.all([voteInfo(voteIds), memberInfo([...new Set([...leaders, ...defectors])])]);
    return { state: "ok", summary, unity, chambers, votes, members };
  } catch (error) {
    if (error instanceof NotReady) return { state: "not_ready" };
    throw error;
  }
}

/** Titles and results of these roll calls (published ones; row-level security hides the rest). */
async function voteInfo(ids: string[]): Promise<Map<string, VoteInfo>> {
  const out = new Map<string, VoteInfo>();
  const db = getSupabase(["votes"]);
  if (!db) return out;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const { data, error } = await db
      .from("votes")
      .select("id, chamber, roll_number, voted_at, question, title, result, bill_id, nomination_ref")
      .in("id", chunk)
      .limit(MAX_ROWS);
    if (error) throw new Error(`votes: ${error.message}`);
    for (const v of (data ?? []) as VoteInfo[]) out.set(v.id, v);
  }
  return out;
}

/** Names, states and parties of these members, 100 ids to a request to keep the address short. */
async function memberInfo(ids: string[]): Promise<Map<string, MemberInfo>> {
  const out = new Map<string, MemberInfo>();
  const db = getSupabase(["members"]);
  if (!db) return out;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const { data, error } = await db
      .from("members")
      .select("bioguide_id, first_name, last_name, terms(chamber, state, party, start_date)")
      .in("bioguide_id", chunk)
      .limit(MAX_ROWS);
    if (error) throw new Error(`members: ${error.message}`);
    for (const m of (data ?? []) as unknown as MemberInfo[]) out.set(m.bioguide_id, m);
  }
  return out;
}

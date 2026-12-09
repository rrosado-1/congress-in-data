/**
 * Reads for the bill pages. Every read but a bills search is cached by Next.js under the tags the sync revalidates
 * (packages/sync/src/bills/ingest.ts addBillTags, bills/link.ts): "bills" for any bill written,
 * "bill:{id}" for each one (the first 1,000 a run; past that only "bills", so every bill read
 * carries both), "votes" and "vote:{id}" for roll calls, "members" when congress-legislators
 * replaces a stub sponsor or cosponsor with the real member.
 *
 * Only columns that the bills migrations (20261206000000_bills.sql, 20261207000000_bill_status.sql)
 * settle are read. Until those migrations are applied, a read that names a missing column or
 * table returns { state: "not_ready" } instead of failing the page.
 */
import type { PostgrestError } from "@supabase/supabase-js";
import type { ActionRow, BillListState, CommitteeActivityRow, CosponsorRow, MemberRecord } from "./bill-view";
import { parseBillSearch, pgArrayOf } from "./bill-view";
import { COMMITTEES_TAG } from "./committee-view";
import { getSupabase } from "./supabase";
import { partyTallies, VOTE_COLUMNS, type VoteRow } from "./votes";
import type { PartyTally } from "./vote-math";

export const BILL_PAGE_SIZE = 50;

/** The tags a bill's own reads carry. */
export function billTags(id: string): string[] {
  return ["bills", `bill:${id}`];
}

/** Errors that mean the bills migrations aren't applied yet (a column, table or relationship is missing). */
export function schemaNotReady(error: Pick<PostgrestError, "code"> | null | undefined): boolean {
  return !!error && ["42703", "42P01", "PGRST200", "PGRST204", "PGRST205"].includes(error.code);
}

/** The sponsor, with what's needed for their party on the day the bill was introduced. */
export const SPONSOR =
  "sponsor:members!sponsor_id(bioguide_id, first_name, last_name, is_stub, terms(chamber, state, party, caucus, start_date, end_date), party_periods(start_date, end_date, party, caucus))";

const LIST_COLUMNS = `id, congress, bill_type, number, title, introduced_date, policy_area, origin_chamber, latest_action_date, latest_action_text, status_stage, status_date, status_detail, cosponsor_count, ${SPONSOR}`;

export interface BillListRow {
  id: string;
  congress: number;
  bill_type: string;
  number: number;
  title: string | null;
  introduced_date: string | null;
  policy_area: string | null;
  origin_chamber: "house" | "senate" | null;
  latest_action_date: string | null;
  latest_action_text: string | null;
  status_stage: string | null;
  status_date: string | null;
  /** bill_info's finer code (PASS_OVER:HOUSE, ENACTED:SIGNED ...). */
  status_detail: string | null;
  cosponsor_count: number | null;
  sponsor: MemberRecord | null;
}

export type BillList =
  | {
      state: "ok";
      bills: BillListRow[];
      total: number;
      /** Bills stored for the Congress, read only when the list came back empty: 0 means they're still loading. */
      congressTotal: number | null;
    }
  | { state: "not_ready" };

export async function listBills(s: BillListState): Promise<BillList | null> {
  const search = parseBillSearch(s.q);
  // Filter-only lists are a small set of addresses and are cached under the sync's tags; a
  // search's free text would add a data-cache entry per search, so searches read uncached.
  const db = getSupabase(["bills", "members"], { cache: !search });
  if (!db) return null;
  let query = db.from("bills").select(LIST_COLUMNS, { count: "exact" }).eq("congress", s.congress);
  if (s.type !== "all") query = query.eq("bill_type", s.type);
  if (s.stage !== "all") query = query.eq("status_stage", s.stage);
  if (s.chamber !== "all") query = query.eq("origin_chamber", s.chamber);
  if (s.policy) query = query.eq("policy_area", s.policy);
  if (s.subject) query = query.contains("subjects", pgArrayOf(s.subject));
  if (search?.kind === "number") {
    query = query.eq("number", search.number);
    if (search.type) query = query.eq("bill_type", search.type);
  } else if (search?.kind === "title") {
    for (const word of search.words) query = query.ilike("title", `%${word}%`);
  }
  const from = (s.page - 1) * BILL_PAGE_SIZE;
  const { data, count, error } = await query
    .order("latest_action_date", { ascending: false, nullsFirst: false })
    .order("number", { ascending: false })
    .order("bill_type", { ascending: true })
    .range(from, from + BILL_PAGE_SIZE - 1);
  if (schemaNotReady(error)) return { state: "not_ready" };
  // Asking for a page past the end is a 416 from PostgREST; that's an empty page, not an error.
  if (error && error.code !== "PGRST103") throw new Error(`bills list: ${error.message}`);
  const bills = ((error ? [] : data) ?? []) as unknown as BillListRow[];
  let congressTotal: number | null = null;
  if (bills.length === 0) {
    const all = await db.from("bills").select("id", { count: "exact", head: true }).eq("congress", s.congress);
    if (all.error) throw new Error(`bills count: ${all.error.message}`);
    congressTotal = all.count ?? 0;
  }
  return { state: "ok", bills, total: count ?? bills.length, congressTotal };
}

// ---------------------------------------------------------------------------
// One bill.
// ---------------------------------------------------------------------------

const BILL_COLUMNS = `id, congress, bill_type, number, title, introduced_date, policy_area, origin_chamber, latest_action_date, latest_action_text, laws, cosponsor_count, status_stage, status_date, status_detail, status_seq, ${SPONSOR}`;

export interface BillRow extends BillListRow {
  laws: string[] | null;
  status_seq: number | null;
}

export interface BillVote extends VoteRow {
  linked_bill_id: string | null;
}

export interface BillDetail {
  state: "ok";
  bill: BillRow;
  actions: ActionRow[];
  cosponsors: CosponsorRow[];
  committees: CommitteeActivityRow[];
  /** Committee names and parents for the bill's Congress, by code (committeeNamesFor). */
  committeeNames: Map<string, CommitteeName>;
  /** Roll calls linked to the bill or cited by its actions, newest first. */
  votes: BillVote[];
  tallies: Map<string, PartyTally[]>;
  talliesAvailable: boolean;
  /** True when the bill has more than MAX_ACTION_PAGES pages of actions and only those were read. */
  actionsCapped: boolean;
  /** The newest CRS summary, or null when there's none yet (or before the summaries migration). */
  summary: BillSummary | null;
  /** CRS legislative subjects, sorted; null when they haven't been read yet (or before the migration). */
  subjects: string[] | null;
}

export interface BillSummary {
  version_code: string;
  action_date: string;
  action_desc: string | null;
  /** Plain text in blocks (see summaryBlocks in bill-view.ts). */
  text: string;
}

/** Rows a page of actions asks for: Supabase's API returns at most 1,000 rows a request (its max rows setting). */
export const ACTION_PAGE_SIZE = 1000;
/** Pages read at most; no bill comes near 10,000 actions. */
const MAX_ACTION_PAGES = 10;

/**
 * A bill's actions, oldest first, read 1,000 at a time until a short page comes back, since a
 * single request is cut at the API's max rows without saying so.
 */
export async function billActions(
  db: NonNullable<ReturnType<typeof getSupabase>>,
  id: string,
): Promise<{ data: ActionRow[] | null; error: PostgrestError | null; capped: boolean }> {
  const rows: ActionRow[] = [];
  for (let page = 0; page < MAX_ACTION_PAGES; page++) {
    const from = page * ACTION_PAGE_SIZE;
    const { data, error } = await db
      .from("bill_actions")
      .select("seq, action_date, source_system, action_code, type, text, vote_ids, committee_codes")
      .eq("bill_id", id)
      .order("seq")
      .range(from, from + ACTION_PAGE_SIZE - 1);
    if (error) return { data: null, error, capped: false };
    rows.push(...((data ?? []) as ActionRow[]));
    if ((data ?? []).length < ACTION_PAGE_SIZE) return { data: rows, error: null, capped: false };
  }
  return { data: rows, error: null, capped: true };
}

/** null: the database isn't connected; "missing": no such bill stored (yet). */
export async function getBill(id: string): Promise<BillDetail | { state: "not_ready" } | "missing" | null> {
  const db = getSupabase([...billTags(id), "members"]);
  if (!db) return null;
  const [bill, actions, cosponsors, committees] = await Promise.all([
    db.from("bills").select(BILL_COLUMNS).eq("id", id).maybeSingle(),
    billActions(db, id),
    db
      .from("bill_cosponsors")
      .select("bioguide_id, sponsorship_date, is_original, withdrawn_date, member:members(bioguide_id, first_name, last_name, is_stub, terms(chamber, state, party, caucus, start_date, end_date), party_periods(start_date, end_date, party, caucus))")
      .eq("bill_id", id)
      .limit(1000),
    db.from("bill_committees").select("committee_code, activity, activity_date").eq("bill_id", id).limit(1000),
  ]);
  for (const r of [bill, actions, cosponsors, committees]) if (schemaNotReady(r.error)) return { state: "not_ready" };
  if (bill.error) throw new Error(`bill ${id}: ${bill.error.message}`);
  if (!bill.data) return "missing";
  for (const [what, r] of [["actions", actions], ["cosponsors", cosponsors], ["committees", committees]] as const) {
    if (r.error) throw new Error(`bill ${id} ${what}: ${r.error.message}`);
  }
  const actionRows = actions.data ?? [];
  const committeeRows = (committees.data ?? []) as CommitteeActivityRow[];
  const cited = [...new Set(actionRows.flatMap((a) => a.vote_ids ?? []))].filter((v) => /^[hs]-\d{1,3}-\d-\d{1,4}$/.test(v));
  const codes = [...new Set(committeeRows.map((c) => c.committee_code.toLowerCase()))];
  const congress = (bill.data as unknown as BillRow).congress;
  const [votes, names, extras] = await Promise.all([billVotes(id, cited), committeeNamesFor(billTags(id), congress, codes), billExtras(db, id)]);
  const { tallies, available } = await partyTallies(votes.map((v) => v.id));
  return {
    state: "ok",
    bill: bill.data as unknown as BillRow,
    actions: actionRows,
    actionsCapped: actions.capped,
    cosponsors: (cosponsors.data ?? []) as unknown as CosponsorRow[],
    committees: committeeRows,
    committeeNames: names,
    votes,
    tallies,
    talliesAvailable: available,
    ...extras,
  };
}

/**
 * A bill's CRS summary and subjects, read apart from the bill so a page still shows the rest
 * before the summaries migration is applied (a missing table or column reads as none).
 */
async function billExtras(db: NonNullable<ReturnType<typeof getSupabase>>, id: string): Promise<Pick<BillDetail, "summary" | "subjects">> {
  const [summary, subjects] = await Promise.all([
    db.from("bill_summaries").select("version_code, action_date, action_desc, text").eq("bill_id", id).maybeSingle(),
    db.from("bills").select("subjects").eq("id", id).maybeSingle(),
  ]);
  if (summary.error && !schemaNotReady(summary.error)) throw new Error(`bill ${id} summary: ${summary.error.message}`);
  if (subjects.error && !schemaNotReady(subjects.error)) throw new Error(`bill ${id} subjects: ${subjects.error.message}`);
  const list = subjects.error ? null : ((subjects.data as { subjects: string[] | null } | null)?.subjects ?? null);
  return { summary: summary.error ? null : ((summary.data as BillSummary | null) ?? null), subjects: list };
}

// ---------------------------------------------------------------------------
// Topics (CRS legislative subjects) across a Congress.
// ---------------------------------------------------------------------------

export type TopicCounts =
  | {
      state: "ok";
      topics: { subject: string; bills: number }[];
      /** Bills of the Congress whose subjects haven't been read yet, and all its bills: the first read takes about a day. */
      unread: number;
      total: number;
    }
  | { state: "not_ready" };

/** Each subject used in a Congress, with how many bills carry it, A to Z (bill_subject_counts). */
export async function topicCounts(congress: number): Promise<TopicCounts | null> {
  const db = getSupabase(["bills"]);
  if (!db) return null;
  // A Congress's subjects number about 1,000 today; Supabase's API caps a response at 1,000 rows,
  // so read in pages.
  const [unread, total] = await Promise.all([
    // A bill whose read failed isn't counted as still to read: it's tried again later, alone.
    db.from("bills").select("id", { count: "exact", head: true }).eq("congress", congress).is("subjects_checked_at", null).is("subjects_failed_at", null),
    db.from("bills").select("id", { count: "exact", head: true }).eq("congress", congress),
  ]);
  if (schemaNotReady(unread.error)) return { state: "not_ready" };
  for (const r of [unread, total]) if (r.error) throw new Error(`topic coverage: ${r.error.message}`);
  const topics: { subject: string; bills: number }[] = [];
  for (let page = 0; page < 20; page++) {
    const from = page * 1000;
    const { data, error } = await db.rpc("bill_subject_counts", { p_congress: congress }, { get: true }).range(from, from + 999);
    if (schemaNotReady(error) || error?.code === "PGRST202") return { state: "not_ready" };
    if (error) throw new Error(`topic counts: ${error.message}`);
    const rows = (data ?? []) as { subject: string; bills: number }[];
    topics.push(...rows);
    if (rows.length < 1000) break;
  }
  return { state: "ok", topics, unread: unread.count ?? 0, total: total.count ?? 0 };
}

/** Votes linked to the bill (votes.linked_bill_id) and votes its actions cite, once each, newest first. */
async function billVotes(id: string, cited: string[]): Promise<BillVote[]> {
  const db = getSupabase(["votes", ...billTags(id)]);
  if (!db) return [];
  const columns = `${VOTE_COLUMNS}, linked_bill_id`;
  const [linked, byId] = await Promise.all([
    db.from("votes").select(columns).eq("linked_bill_id", id).limit(500),
    cited.length ? db.from("votes").select(columns).in("id", cited) : Promise.resolve({ data: [], error: null }),
  ]);
  // Before the bills migration votes has no linked_bill_id: fall back to the vote file's bill.
  let linkedRows = linked.data as unknown as BillVote[] | null;
  if (schemaNotReady(linked.error)) {
    const fallback = await db.from("votes").select(VOTE_COLUMNS).eq("bill_id", id).limit(500);
    if (fallback.error) throw new Error(`bill ${id} votes: ${fallback.error.message}`);
    linkedRows = ((fallback.data ?? []) as unknown as VoteRow[]).map((v) => ({ ...v, linked_bill_id: v.bill_id }));
  } else if (linked.error) throw new Error(`bill ${id} votes: ${linked.error.message}`);
  if (byId.error && !schemaNotReady(byId.error)) throw new Error(`bill ${id} cited votes: ${byId.error.message}`);
  const all = new Map<string, BillVote>();
  for (const v of [...(linkedRows ?? []), ...((byId.error ? [] : byId.data) as unknown as BillVote[])]) all.set(v.id, v);
  return [...all.values()].sort((a, b) => b.voted_at.localeCompare(a.voted_at) || b.roll_number - a.roll_number);
}

// ---------------------------------------------------------------------------
// Committee names, for the bill page.
// ---------------------------------------------------------------------------

export interface CommitteeName {
  name: string;
  /** The committee a subcommittee sits under, from the sources (a code doesn't always say it). */
  parent: string | null;
}

/**
 * Names for a bill's committee codes: the bill's Congress's names (committee_congresses), else the
 * current record (committees) for codes that Congress has no name for. Read under the bill's tags
 * and "committees", so a cached bill page picks up names when the committees load or change.
 */
export async function committeeNamesFor(tags: string[], congress: number, codes: string[]): Promise<Map<string, CommitteeName>> {
  const names = new Map<string, CommitteeName>();
  const db = getSupabase([...tags, COMMITTEES_TAG]);
  if (!db || codes.length === 0) return names;
  const [perCongress, current] = await Promise.all([
    db.from("committee_congresses").select("code, name, parent_code").eq("congress", congress).in("code", codes),
    db.from("committees").select("code, name, parent_code").in("code", codes),
  ]);
  // A missing table or column (the migration isn't applied yet) leaves codes unnamed, as before.
  for (const r of [perCongress, current]) {
    if (r.error) continue;
    for (const c of (r.data ?? []) as { code: string; name: string; parent_code: string | null }[]) {
      const code = c.code.toLowerCase();
      if (!names.has(code)) names.set(code, { name: c.name, parent: c.parent_code?.toLowerCase() ?? null });
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// The bill a vote is on, for the vote page.
// ---------------------------------------------------------------------------

export interface VoteBillLink {
  linked_bill_id: string | null;
  /** agree, file_only, actions_only, disagree (see the bills migration); null when neither names a bill. */
  bill_link: string | null;
  bill_id_from_actions: string | null;
  /** The linked bill as stored, or null when it isn't stored yet. */
  bill: { id: string; title: string | null; status_stage: string | null; status_date: string | null; origin_chamber: string | null } | null;
}

/** null until the bills migration adds the link columns (or with no database). */
export async function getVoteBillLink(voteId: string): Promise<VoteBillLink | null> {
  const db = getSupabase(["votes", `vote:${voteId}`]);
  if (!db) return null;
  const { data, error } = await db.from("votes").select("linked_bill_id, bill_link, bill_id_from_actions").eq("id", voteId).maybeSingle();
  if (error || !data) return null;
  const link = data as Omit<VoteBillLink, "bill">;
  if (!link.linked_bill_id) return { ...link, bill: null };
  const billDb = getSupabase(billTags(link.linked_bill_id));
  const bill = billDb
    ? await billDb.from("bills").select("id, title, status_stage, status_date, origin_chamber").eq("id", link.linked_bill_id).maybeSingle()
    : null;
  return { ...link, bill: bill && !bill.error && bill.data ? (bill.data as VoteBillLink["bill"]) : null };
}

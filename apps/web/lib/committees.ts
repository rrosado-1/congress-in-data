/**
 * Reads for the committee pages, from the tables PR 12's migration adds
 * (supabase/migrations/20261210000000_committees.sql). Cached by Next.js under the tags the sync
 * revalidates (packages/sync/src/committees/run.ts): "committees" whenever the night's committee
 * write changed anything or wrote a roster snapshot, "committee:{code}" for each committee whose
 * roster changed, "member:{id}" for each member whose assignments changed. Member records are read
 * under "members", bill counts and bill lists under "bills".
 *
 * Until the migration is applied, or before the first nightly load, the reads return
 * { state: "not_ready" } instead of failing the page. Every read that could pass the API's 1,000
 * rows a request is paged (readAll) and checked against its exact count.
 */
import type { PostgrestError } from "@supabase/supabase-js";
import type { BillListRow } from "./bills";
import { schemaNotReady, SPONSOR } from "./bills";
import {
  committeeBills,
  COMMITTEES_TAG,
  type ActivityFilter,
  type BillCounts,
  type CommitteeActivity,
  type CommitteeBill,
  type CommitteeChamber,
  type CommitteeCongressRow,
  type RosterMemberRecord,
  type StintRow,
} from "./committee-view";
import { membersById, readAll } from "./members";
import { getSupabase } from "./supabase";

export function committeeTags(code: string): string[] {
  return [COMMITTEES_TAG, `committee:${code}`];
}

type Db = NonNullable<ReturnType<typeof getSupabase>>;
type Page<T> = PromiseLike<{ data: T[] | null; error: PostgrestError | null; count?: number | null }>;

/**
 * Errors meaning the committee tables or view aren't there yet (the migration isn't applied, or the
 * API hasn't reloaded its schema): a missing table, column or relationship.
 */
export function committeesNotReady(error: Pick<PostgrestError, "code"> | null | undefined): boolean {
  return schemaNotReady(error);
}

class NotReady extends Error {}

function check<T>(r: { data: T; error: PostgrestError | null }, what: string): T {
  if (committeesNotReady(r.error)) throw new NotReady();
  if (r.error) throw new Error(`${what}: ${r.error.message}`);
  return r.data;
}

const CONGRESS_COLUMNS = "congress, code, chamber, name, type, parent_code";
const STINT_COLUMNS = "committee_code, bioguide_id, side, rank, title, first_seen, last_seen";
const COUNT_COLUMNS =
  "congress, committee_code, bills, referred, hearings, markup, reported, discharged, other_activity, referred_reported, referred_passed_chamber, referred_became_law, latest_activity";

export interface Snapshots {
  /** The Congress's first roster: nothing is known about membership before it. */
  first: string | null;
  /** The latest: a stint last seen then is running, and the page's "as of" date. */
  latest: string | null;
  /** When the latest was read. */
  latestAt: string | null;
}

async function snapshots(db: Db, congress: number): Promise<Snapshots> {
  const [first, latest] = await Promise.all([
    db.from("committee_snapshots").select("read_on").eq("congress", congress).order("read_on", { ascending: true }).limit(1),
    db.from("committee_snapshots").select("read_on, read_at").eq("congress", congress).order("read_on", { ascending: false }).limit(1),
  ]);
  const a = check(first, "committee snapshots") as { read_on: string }[] | null;
  const b = check(latest, "committee snapshots") as { read_on: string; read_at: string }[] | null;
  return { first: a?.[0]?.read_on ?? null, latest: b?.[0]?.read_on ?? null, latestAt: b?.[0]?.read_at ?? null };
}

/**
 * The Congress's stints that had begun by the snapshot day `asOf`, every page: on these committees
 * (`codes`), of one member (`bioguide`), or all of them. A stint last seen on that day or later is
 * running (rosterMembers, memberSeats). The day is in the request's address, so its cache entry is
 * the snapshot day's: the snapshot read and this one are cached apart, and a stints entry cached
 * under an older day would mark the whole roster as having left (or miss a night's joins).
 */
async function stintsFor(
  db: Db,
  congress: number,
  which: { codes?: string[]; bioguide?: string },
  asOf: string,
): Promise<{ rows: StintRow[]; capped: boolean }> {
  const r = await readAll<StintRow>((from, to) => {
    let q = db.from("committee_members").select(STINT_COLUMNS, { count: "exact" }).eq("congress", congress);
    if (which.codes) q = q.in("committee_code", which.codes);
    if (which.bioguide) q = q.eq("bioguide_id", which.bioguide);
    q = q.lte("first_seen", asOf);
    return q.order("committee_code").order("bioguide_id").order("first_seen").range(from, to) as unknown as Page<StintRow>;
  });
  check(r, "committee members");
  return { rows: r.data.map((s) => ({ ...s, rank: s.rank === null ? null : Number(s.rank) })), capped: r.capped };
}

/** Member records (names, terms, party periods) for the stints' members. */
async function rosterRecords(ids: string[]): Promise<Map<string, RosterMemberRecord>> {
  const db = getSupabase(["members"]);
  const out = new Map<string, RosterMemberRecord>();
  if (!db) return out;
  for (const m of await membersById(db, [...new Set(ids)].sort())) out.set(m.bioguide_id, m);
  return out;
}

interface Counts {
  /** committee_bill_counts rows by code; null when the view isn't there. */
  counts: Map<string, BillCounts> | null;
  /**
   * Referred bills with no stage yet, by code (committee_unstaged_referrals; a code with none isn't
   * listed); null when that view isn't there, and then the funnel can't be shown.
   */
  unstaged: Map<string, number> | null;
  capped: boolean;
}

async function countsFor(congress: number, codes: string[] | null, withUnstaged: boolean): Promise<Counts> {
  const db = getSupabase([COMMITTEES_TAG, "bills"]);
  if (!db) return { counts: null, unstaged: null, capped: false };
  const [r, u] = await Promise.all([
    readAll<BillCounts>((from, to) => {
      let q = db.from("committee_bill_counts").select(COUNT_COLUMNS, { count: "exact" }).eq("congress", congress);
      if (codes) q = q.in("committee_code", codes);
      return q.order("committee_code").range(from, to) as unknown as Page<BillCounts>;
    }),
    withUnstaged
      ? readAll<{ committee_code: string; referred_no_stage: number }>((from, to) => {
          let q = db.from("committee_unstaged_referrals").select("committee_code, referred_no_stage", { count: "exact" }).eq("congress", congress);
          if (codes) q = q.in("committee_code", codes);
          return q.order("committee_code").range(from, to) as unknown as Page<{ committee_code: string; referred_no_stage: number }>;
        })
      : Promise.resolve(null),
  ]);
  if (committeesNotReady(r.error)) return { counts: null, unstaged: null, capped: false };
  if (r.error) throw new Error(`committee bill counts: ${r.error.message}`);
  let unstaged: Map<string, number> | null = null;
  if (u && !committeesNotReady(u.error)) {
    if (u.error) throw new Error(`committee unstaged referrals: ${u.error.message}`);
    unstaged = new Map(u.data.map((x) => [x.committee_code.toLowerCase(), Number(x.referred_no_stage)]));
  }
  return { counts: new Map(r.data.map((c) => [c.committee_code.toLowerCase(), c])), unstaged, capped: r.capped || !!u?.capped };
}

/** Every committee and subcommittee of the Congress (committee_congresses), every page. */
async function congressCommittees(db: Db, congress: number): Promise<{ data: CommitteeCongressRow[]; capped: boolean }> {
  const r = await readAll<CommitteeCongressRow>((from, to) =>
    db.from("committee_congresses").select(CONGRESS_COLUMNS, { count: "exact" }).eq("congress", congress).order("code").range(from, to) as unknown as Page<CommitteeCongressRow>,
  );
  check(r, "committees");
  return r;
}

// ---------------------------------------------------------------------------
// /committees
// ---------------------------------------------------------------------------

export type CommitteeList =
  | {
      state: "ok";
      /** The Congress's committees and subcommittees (none until its first nightly load). */
      committees: CommitteeCongressRow[];
      /** The stints begun by the latest snapshot; those last seen then (or later) are running. */
      stints: StintRow[];
      members: Map<string, RosterMemberRecord>;
      snapshots: Snapshots;
      /** Bill counts by code; null until the view exists. */
      counts: Map<string, BillCounts> | null;
      capped: boolean;
    }
  | { state: "not_ready" };

export async function listCommittees(congress: number): Promise<CommitteeList | null> {
  const db = getSupabase([COMMITTEES_TAG]);
  if (!db) return null;
  try {
    const [committees, snaps] = await Promise.all([congressCommittees(db, congress), snapshots(db, congress)]);
    const [stints, counts] = await Promise.all([
      snaps.latest ? stintsFor(db, congress, {}, snaps.latest) : Promise.resolve({ rows: [], capped: false }),
      countsFor(congress, null, false),
    ]);
    const members = await rosterRecords(stints.rows.map((s) => s.bioguide_id));
    return {
      state: "ok",
      committees: committees.data,
      stints: stints.rows,
      members,
      snapshots: snaps,
      counts: counts.counts,
      capped: committees.capped || stints.capped || counts.capped,
    };
  } catch (e) {
    if (e instanceof NotReady) return { state: "not_ready" };
    throw e;
  }
}

// ---------------------------------------------------------------------------
// /committees/[code]
// ---------------------------------------------------------------------------

export interface CommitteeRecord {
  code: string;
  chamber: CommitteeChamber;
  name: string;
  parent_code: string | null;
  url: string | null;
  type: string | null;
  is_current: boolean | null;
  jurisdiction: string | null;
}

export interface CommitteeDetail {
  state: "ok";
  /** The current record (committees); null when only a Congress's name is stored. */
  record: CommitteeRecord | null;
  /** The committee's name, type and parent in each Congress the site holds, newest first. */
  congresses: CommitteeCongressRow[];
  /** In the Congress shown; null when the committee isn't listed in it. */
  here: CommitteeCongressRow | null;
  parent: CommitteeCongressRow | null;
  subcommittees: CommitteeCongressRow[];
  /** Every stint this Congress on the committee and its subcommittees. */
  stints: StintRow[];
  members: Map<string, RosterMemberRecord>;
  snapshots: Snapshots;
  /** Bill counts for the committee and its subcommittees by code; null until the view exists. */
  counts: Map<string, BillCounts> | null;
  /** Referred bills with no stage yet, by code; null until that view exists. */
  unstaged: Map<string, number> | null;
  capped: boolean;
}

/**
 * null: the database isn't connected; "missing": no committee has this code. Before the committee
 * tables are there, or before their first load, every code is not_ready.
 */
export async function getCommittee(code: string, congress: number): Promise<CommitteeDetail | { state: "not_ready" } | "missing" | null> {
  const db = getSupabase(committeeTags(code));
  if (!db) return null;
  try {
    const [record, names, subs, snaps] = await Promise.all([
      db.from("committees").select("code, chamber, name, parent_code, url, type, is_current, jurisdiction").eq("code", code).maybeSingle(),
      db.from("committee_congresses").select(CONGRESS_COLUMNS).eq("code", code).order("congress", { ascending: false }).limit(100),
      db.from("committee_congresses").select(CONGRESS_COLUMNS).eq("congress", congress).eq("parent_code", code).order("code").limit(1000),
      snapshots(db, congress),
    ]);
    const rec = check(record, `committee ${code}`) as CommitteeRecord | null;
    const congresses = (check(names, `committee ${code} names`) ?? []) as CommitteeCongressRow[];
    const subcommittees = ((check(subs, `committee ${code} subcommittees`) ?? []) as CommitteeCongressRow[]).filter((s) => s.code !== code)
      .sort((a, b) => a.name.localeCompare(b.name) || a.code.localeCompare(b.code));
    if (!rec && congresses.length === 0) {
      // Before the first load every code is unknown: say committees are coming, not "no such committee".
      const any = await db.from("committees").select("code", { count: "exact", head: true });
      check(any, "committees");
      return (any.count ?? 0) > 0 ? "missing" : { state: "not_ready" };
    }
    const here = congresses.find((c) => c.congress === congress) ?? null;
    const parentCode = here ? here.parent_code : (rec?.parent_code ?? null);
    const codes = [code, ...subcommittees.map((s) => s.code)];
    const [parent, stints, counts] = await Promise.all([
      parentCode && parentCode !== code
        ? db.from("committee_congresses").select(CONGRESS_COLUMNS).eq("congress", congress).eq("code", parentCode).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      here && snaps.latest ? stintsFor(db, congress, { codes }, snaps.latest) : Promise.resolve({ rows: [], capped: false }),
      here ? countsFor(congress, codes, true) : Promise.resolve({ counts: null, unstaged: null, capped: false }),
    ]);
    const parentRow = check(parent, `committee ${code} parent`) as CommitteeCongressRow | null;
    const members = await rosterRecords(stints.rows.map((s) => s.bioguide_id));
    return {
      state: "ok",
      record: rec,
      congresses,
      here,
      parent: parentRow,
      subcommittees,
      stints: stints.rows,
      members,
      snapshots: snaps,
      counts: counts.counts,
      unstaged: counts.unstaged,
      capped: stints.capped || counts.capped,
    };
  } catch (e) {
    if (e instanceof NotReady) return { state: "not_ready" };
    throw e;
  }
}

export type CommitteeBillPage =
  | {
      state: "ok";
      /** Bills with an activity the filter keeps, in all. */
      total: number;
      /** This page's bills, newest activity first, with the bill where it's stored. */
      bills: (CommitteeBill & { bill: BillListRow | null })[];
      capped: boolean;
    }
  | { state: "not_ready" };

const BILL_COLUMNS = `id, congress, bill_type, number, title, introduced_date, policy_area, origin_chamber, latest_action_date, latest_action_text, status_stage, status_date, status_detail, cosponsor_count, ${SPONSOR}`;

/**
 * A page of the committee's bills in the Congress, newest activity first. Reads every activity row
 * for the code (a bill's ID starts with its Congress), puts them together by bill, then reads the
 * page's bills. A bill stored under its code only counts for that code: a subcommittee's activity
 * is on the subcommittee's own page.
 */
export async function getCommitteeBills(code: string, congress: number, filter: ActivityFilter, page: number, pageSize: number): Promise<CommitteeBillPage | null> {
  const db = getSupabase(["bills", ...committeeTags(code)]);
  if (!db) return null;
  const rows = await readAll<CommitteeActivity>((from, to) =>
    db
      .from("bill_committees")
      .select("bill_id, activity, activity_date", { count: "exact" })
      .eq("committee_code", code)
      .like("bill_id", `${congress}-%`)
      .order("bill_id")
      .order("activity")
      .order("activity_date")
      .range(from, to) as unknown as Page<CommitteeActivity>,
  );
  if (schemaNotReady(rows.error)) return { state: "not_ready" };
  if (rows.error) throw new Error(`committee ${code} bills: ${rows.error.message}`);
  const all = committeeBills(rows.data, filter);
  const slice = all.slice((page - 1) * pageSize, page * pageSize);
  const bills = new Map<string, BillListRow>();
  if (slice.length) {
    const { data, error } = await db.from("bills").select(BILL_COLUMNS).in("id", slice.map((b) => b.billId));
    if (schemaNotReady(error)) return { state: "not_ready" };
    if (error) throw new Error(`committee ${code} bill details: ${error.message}`);
    for (const b of (data ?? []) as unknown as BillListRow[]) bills.set(b.id, b);
  }
  return { state: "ok", total: all.length, bills: slice.map((b) => ({ ...b, bill: bills.get(b.billId) ?? null })), capped: rows.capped };
}

// ---------------------------------------------------------------------------
// The member page's committees.
// ---------------------------------------------------------------------------

export type MemberCommittees =
  | {
      state: "ok";
      /** The Congress's committees and subcommittees, for names and parents (none before its first load). */
      committees: CommitteeCongressRow[];
      /** The member's stints this Congress begun by the latest snapshot; none before the first roster. */
      stints: StintRow[];
      snapshots: Snapshots;
      capped: boolean;
    }
  | { state: "not_ready" };

/**
 * A member's committee and subcommittee stints in the Congress, with the Congress's committees.
 * Cached under "committees" (sent whenever a roster snapshot is written) and "member:{id}" (sent
 * when their assignments change); the stints read carries the snapshot day, as on the committee
 * pages.
 */
export async function getMemberCommittees(bioguide: string, congress: number): Promise<MemberCommittees | null> {
  const db = getSupabase([COMMITTEES_TAG, `member:${bioguide}`]);
  if (!db) return null;
  try {
    const [committees, snaps] = await Promise.all([congressCommittees(db, congress), snapshots(db, congress)]);
    const stints = snaps.latest ? await stintsFor(db, congress, { bioguide }, snaps.latest) : { rows: [], capped: false };
    return { state: "ok", committees: committees.data, stints: stints.rows, snapshots: snaps, capped: committees.capped || stints.capped };
  } catch (e) {
    if (e instanceof NotReady) return { state: "not_ready" };
    throw e;
  }
}

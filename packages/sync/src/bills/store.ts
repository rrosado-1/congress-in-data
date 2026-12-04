/**
 * Writes one bill and its lists (actions, cosponsors, committee activity) in a transaction, so the
 * site never sees a bill with half its actions.
 *
 * - Idempotent: the bill row is an upsert and its lists are replaced as a whole.
 * - Never older over newer: the upsert only goes through when the copy's updateDate is at least the
 *   stored one, so a backfill and the 30-minute sync fetching the same bill can't undo each other.
 * - Sponsors and cosponsors missing from members get a stub row first (members.is_stub), so the
 *   foreign keys hold; a real row is never touched (on conflict do nothing).
 * - The derived status (status_stage, status_date, status_detail, status_seq, status_unmapped;
 *   see derive.ts) is computed from the actions just written, in the same transaction, so a bill's
 *   stage never disagrees with its actions.
 */
import { retryOnDeadlock, type Queryable, type Sql } from "../db.js";
import { rollCallResults, statusFromRows, storedUnmapped, type StatusBill, type StatusRow, type StoredStatus } from "./derive.js";
import type { BillActionRow, BillCommitteeRow, MemberRef, ParsedBill, ParsedCosponsor } from "./parse.js";

export interface FetchedBill {
  bill: ParsedBill;
  actions: BillActionRow[];
  /** Empty when the item's counts said there were none (the list isn't read then). */
  cosponsors: ParsedCosponsor[];
  committees: BillCommitteeRow[];
}

export type StoreBillOutcome = "written" | "stale";

/** A Postgres text[] literal, every element quoted ({"Public Law 119-21"}). */
export function pgTextArray(values: readonly string[]): string {
  return `{${values.map((v) => `"${v.replace(/(["\\])/g, "\\$1")}"`).join(",")}}`;
}

/** Rows per multi-row insert. */
const CHUNK = 500;

/** Stubs are dated at the epoch so they never look like a member refresh (see the migration). */
const STUB_UPDATED_AT = new Date(0);

export function stubRows(fetched: FetchedBill): { bioguide_id: string; first_name: string; last_name: string; full_name: string; is_stub: boolean; updated_at: Date }[] {
  const refs = new Map<string, MemberRef>();
  if (fetched.bill.sponsor) refs.set(fetched.bill.sponsor.bioguideId, fetched.bill.sponsor);
  for (const c of fetched.cosponsors) if (!refs.has(c.member.bioguideId)) refs.set(c.member.bioguideId, c.member);
  // Sorted, so two workers writing bills with the same new people lock their rows in one order.
  return [...refs.values()].sort((a, b) => (a.bioguideId < b.bioguideId ? -1 : a.bioguideId > b.bioguideId ? 1 : 0)).map((m) => ({
    bioguide_id: m.bioguideId,
    first_name: m.firstName,
    last_name: m.lastName,
    full_name: m.fullName,
    is_stub: true,
    updated_at: STUB_UPDATED_AT,
  }));
}

/**
 * Derives a bill's status from its action rows and the stored roll calls they cite, and writes it
 * to the bill. storeBill calls it in its transaction, after the actions.
 */
export async function writeBillStatus(sql: Queryable, bill: StatusBill, rows: readonly StatusRow[]): Promise<StoredStatus> {
  const status = statusFromRows(bill, rows, await rollCallResults(sql, rows.flatMap((r) => r.vote_ids ?? [])));
  const unmapped = storedUnmapped(status.unmapped);
  await sql`
    update bills set status_stage = ${status.stage}, status_date = ${status.date}, status_detail = ${status.detail},
      status_seq = ${status.seq}, status_unmapped = ${unmapped === null ? null : pgTextArray(unmapped)}::text[]
    where id = ${bill.id}`;
  return status;
}

export interface StoreBillOptions {
  /** Called with the status written for the bill (not for a stale copy). */
  onStatus?: (status: StoredStatus) => void;
}

export async function storeBill(sql: Sql, fetched: FetchedBill, fetchedAt: Date, options: StoreBillOptions = {}): Promise<StoreBillOutcome> {
  // Retried as a whole if Postgres picks it as a deadlock victim against the nightly member load.
  return retryOnDeadlock(() => storeBillOnce(sql, fetched, fetchedAt, options));
}

async function storeBillOnce(sql: Sql, fetched: FetchedBill, fetchedAt: Date, options: StoreBillOptions): Promise<StoreBillOutcome> {
  const b = fetched.bill;
  return sql.begin(async (tx) => {
    const stubs = stubRows(fetched);
    if (stubs.length > 0) {
      await tx`insert into members ${tx(stubs, "bioguide_id", "first_name", "last_name", "full_name", "is_stub", "updated_at")} on conflict (bioguide_id) do nothing`;
    }
    const written = await tx<{ id: string }[]>`
      insert into bills (
        id, congress, bill_type, number, title, introduced_date, policy_area, sponsor_id, latest_action_date,
        latest_action_text, laws, cosponsor_count, origin_chamber, api_update_date, fetched_at, updated_at
      ) values (
        ${b.id}, ${b.congress}, ${b.billType}, ${b.number}, ${b.title}, ${b.introducedDate}, ${b.policyArea},
        ${b.sponsor?.bioguideId ?? null}, ${b.latestActionDate}, ${b.latestActionText}, ${pgTextArray(b.laws)}::text[],
        ${b.counts.cosponsors}, ${b.originChamber}, ${b.apiUpdateDate}, ${fetchedAt}, now()
      )
      on conflict (id) do update set
        title = excluded.title, introduced_date = excluded.introduced_date, policy_area = excluded.policy_area,
        sponsor_id = excluded.sponsor_id, latest_action_date = excluded.latest_action_date,
        latest_action_text = excluded.latest_action_text, laws = excluded.laws, cosponsor_count = excluded.cosponsor_count,
        origin_chamber = excluded.origin_chamber, api_update_date = excluded.api_update_date,
        fetched_at = excluded.fetched_at, updated_at = now()
      where bills.api_update_date is null or excluded.api_update_date >= bills.api_update_date
      returning id`;
    if (written.length === 0) return "stale";

    await tx`delete from bill_actions where bill_id = ${b.id}`;
    for (let i = 0; i < fetched.actions.length; i += CHUNK) {
      const rows = fetched.actions.slice(i, i + CHUNK).map((a) => ({
        bill_id: b.id,
        ...a,
        vote_ids: a.vote_ids === null ? null : pgTextArray(a.vote_ids),
        committee_codes: a.committee_codes === null ? null : pgTextArray(a.committee_codes),
      }));
      await tx`insert into bill_actions ${tx(rows, "bill_id", "seq", "action_date", "action_time", "source_system", "action_code", "type", "text", "vote_ids", "committee_codes")}`;
    }
    const status = await writeBillStatus(tx, b, fetched.actions);
    options.onStatus?.(status);

    await tx`delete from bill_cosponsors where bill_id = ${b.id}`;
    for (let i = 0; i < fetched.cosponsors.length; i += CHUNK) {
      const rows = fetched.cosponsors.slice(i, i + CHUNK).map((c) => ({
        bill_id: b.id,
        bioguide_id: c.member.bioguideId,
        sponsorship_date: c.sponsorshipDate,
        is_original: c.isOriginal,
        withdrawn_date: c.withdrawnDate,
      }));
      await tx`insert into bill_cosponsors ${tx(rows, "bill_id", "bioguide_id", "sponsorship_date", "is_original", "withdrawn_date")}`;
    }

    await tx`delete from bill_committees where bill_id = ${b.id}`;
    for (let i = 0; i < fetched.committees.length; i += CHUNK) {
      const rows = fetched.committees.slice(i, i + CHUNK).map((c) => ({ bill_id: b.id, ...c }));
      await tx`insert into bill_committees ${tx(rows, "bill_id", "committee_code", "activity", "activity_date")}`;
    }
    return "written";
  }) as Promise<StoreBillOutcome>;
}

/**
 * Records that a bill was read again and found unchanged (its item's updateDate is the stored
 * one), so the next listing of the same change skips it. Nothing else changes, so no cache tag.
 */
export async function touchBill(sql: Sql, id: string, apiUpdateDate: string, fetchedAt: Date): Promise<void> {
  await sql`update bills set fetched_at = ${fetchedAt} where id = ${id} and api_update_date = ${apiUpdateDate}`;
}

export interface StoredFetchState {
  apiUpdateDate: Date | null;
  fetchedAt: Date | null;
}

/** What the sync knows about listed bills, to decide which to read again. */
export async function fetchStates(sql: Sql, ids: string[]): Promise<Map<string, StoredFetchState>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<{ id: string; api_update_date: Date | null; fetched_at: Date | null }[]>`
    select id, api_update_date, fetched_at from bills where id = any(${ids}::text[])`;
  return new Map(rows.map((r) => [r.id, { apiUpdateDate: r.api_update_date, fetchedAt: r.fetched_at }]));
}

/** Bills stored for a Congress and type, against the list's pagination.count. */
export async function storedCount(sql: Sql, congress: number, billType: string): Promise<number> {
  const [row] = await sql<{ n: number }[]>`select count(*)::int as n from bills where congress = ${congress} and bill_type = ${billType}`;
  return row?.n ?? 0;
}

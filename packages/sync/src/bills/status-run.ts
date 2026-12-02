/**
 * Bill status over every stored bill, for the nightly and the status command, and the /law check.
 *
 * - recomputeBillStatuses redoes stored bills' status from their stored actions and the stored
 *   roll calls, with no Congress.gov requests, and writes the ones that changed. A bill's actions
 *   and item only change through storeBill, which writes the status with them, so the nightly
 *   redoes only bills whose actions cite a roll call (a roll call stored after its bill can change
 *   a result); `npm run sync:status` redoes every bill, after the patterns in status.ts change.
 * - It can run alongside the bill syncs. Each batch, its actions and roll calls are read from one
 *   snapshot (a read-only REPEATABLE READ transaction), and a status is written only if the bill's
 *   updated_at is still the one read: storeBill sets it on every store, so a bill stored again in
 *   between keeps the status storeBill wrote with its newer actions, and is counted as skipped.
 * - healUnstagedForRun, in the nightly, gives a stage to bills that have stored actions but none
 *   (stored by code that didn't derive it, as backfill run 7 did on Dec 2, 2026): the same
 *   recompute, over those bills only, oldest id first, at most SELF_HEAL_STAGE_LIMIT a night.
 * - checkLaws holds the result to Congress.gov's own /law/{congress} list.
 */
import type { Queryable, Sql } from "../db.js";
import { DEFAULT_SELF_HEAL_STAGE_LIMIT } from "../env.js";
import type { JobContext } from "../jobs/context.js";
import { log } from "../log.js";
import type { BillApi } from "./api.js";
import { rollCallResults, statusFromRows, storedUnmapped, UnmappedCounter, type StatusRow, type StoredStatus, type UnmappedTally } from "./derive.js";
import { addBillTags, listPage } from "./ingest.js";
import { parseBillList, type BillType } from "./parse.js";
import { pgTextArray } from "./store.js";
import type { BillStage } from "./status.js";

export interface RecomputeSummary {
  bills: number;
  changed: number;
  /** Bills stored again between the read and the write: their newer status is kept. */
  skipped: number;
  /** Bills whose status couldn't be derived (logged; their stored status is left as it was), up to 20 ids. */
  failed: number;
  failedIds: string[];
  byStage: Partial<Record<BillStage, number>>;
  unmapped: UnmappedTally;
  /** Changed bills, up to 20. */
  changedIds: string[];
}

export interface RecomputeOptions {
  /** Only this Congress's bills. */
  congress?: number;
  /** Only bills whose actions cite a roll call: the ones a newly stored vote can change. */
  citingVotes?: boolean;
  /** Only bills with stored actions but no stage: the ones the nightly's self-heal fixes. */
  unstaged?: boolean;
  /** Bills read at most, over all batches (the self-heal's cap). */
  limit?: number;
  /** Bills read per query (with their actions). */
  batchSize?: number;
  /** Called with each bill whose stored status changed. */
  onChanged?: (id: string) => void;
}

export interface StoredBillRow {
  id: string;
  bill_type: BillType;
  number: number;
  title: string | null;
  laws: string[] | null;
  status_stage: string | null;
  status_date: string | Date | null;
  status_detail: string | null;
  status_seq: number | null;
  status_unmapped: string[] | null;
  /** Set by storeBill on every store: the row's version for the guarded write. */
  updated_at: string;
}

const literal = (texts: string[] | null): string | null => (texts === null ? null : pgTextArray(texts));

const dayString = (d: string | Date | null): string | null => (d === null ? null : typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10));

function sameStatus(row: StoredBillRow, status: StoredStatus): boolean {
  const stored = row.status_unmapped ?? [];
  const wanted = storedUnmapped(status.unmapped) ?? [];
  return (
    row.status_stage === status.stage &&
    dayString(row.status_date) === status.date &&
    row.status_detail === status.detail &&
    row.status_seq === status.seq &&
    stored.length === wanted.length &&
    stored.every((t, i) => t === wanted[i])
  );
}

export interface BatchFilter {
  /** Ids after this one (keyset paging by id). */
  after: string;
  congress: number | null;
  citingVotes: boolean;
  unstaged: boolean;
  limit: number;
}

/**
 * One batch of stored bills for the recompute, in id order. The self-heal's filter (no stage, and
 * at least one stored action) walks bills_pkey and probes bill_actions_pkey (bill_id, seq) per bill;
 * a partial index wouldn't pay for itself at a few thousand bills a Congress.
 */
export async function readBillBatch(tx: Queryable, f: BatchFilter): Promise<StoredBillRow[]> {
  const rows = await tx<StoredBillRow[]>`
    select id, bill_type, number, title, laws, status_stage, status_date::text as status_date, status_detail, status_seq, status_unmapped, updated_at::text as updated_at
    from bills
    where id > ${f.after} and (${f.congress}::int is null or congress = ${f.congress}::int)
      and (not ${f.citingVotes}::boolean or exists (select 1 from bill_actions a where a.bill_id = bills.id and a.vote_ids is not null))
      and (not ${f.unstaged}::boolean or (status_stage is null and exists (select 1 from bill_actions a where a.bill_id = bills.id)))
    order by id
    limit ${f.limit}`;
  return [...rows];
}

/** Bills with stored actions but no stage: what the self-heal is for, and what the health check counts. */
export async function countUnstagedBills(sql: Queryable): Promise<number> {
  const [row] = await sql<{ n: string | number }[]>`
    select count(*) as n from bills b
    where b.status_stage is null and exists (select 1 from bill_actions a where a.bill_id = b.id)`;
  return Number(row?.n ?? 0);
}

/**
 * Recomputes every stored bill's status from its stored actions and the stored roll calls, and
 * writes the ones that changed. Reads only the database.
 */
export async function recomputeBillStatuses(sql: Sql, options: RecomputeOptions = {}): Promise<RecomputeSummary> {
  const batchSize = options.batchSize ?? 500;
  const congress = options.congress ?? null;
  const citingVotes = options.citingVotes ?? false;
  const unstaged = options.unstaged ?? false;
  const summary: RecomputeSummary = { bills: 0, changed: 0, skipped: 0, failed: 0, failedIds: [], byStage: {}, unmapped: { bills: 0, actions: 0, top: [] }, changedIds: [] };
  const counter = new UnmappedCounter();
  let after = "";
  for (;;) {
    const want = options.limit === undefined ? batchSize : Math.min(batchSize, options.limit - summary.bills);
    if (want <= 0) break;
    // The batch, its actions and the roll calls they cite, from one snapshot.
    const { bills, actions, results } = await sql.begin("isolation level repeatable read read only", async (tx) => {
      const bills = await readBillBatch(tx, { after, congress, citingVotes, unstaged, limit: want });
      if (bills.length === 0) return { bills, actions: [], results: new Map<string, boolean>() };
      const actions = await tx<(StatusRow & { bill_id: string })[]>`
        select bill_id, seq, action_date::text as action_date, text, action_code, source_system, vote_ids, committee_codes
        from bill_actions
        where bill_id = any(${bills.map((b) => b.id)}::text[])
        order by bill_id, seq`;
      const results = await rollCallResults(tx, actions.flatMap((a) => a.vote_ids ?? []));
      return { bills: [...bills], actions: [...actions], results };
    });
    if (bills.length === 0) break;
    after = bills[bills.length - 1]!.id;

    const byBill = new Map<string, StatusRow[]>();
    for (const a of actions) {
      const list = byBill.get(a.bill_id);
      if (list) list.push(a);
      else byBill.set(a.bill_id, [a]);
    }

    const changed: { id: string; stage: string; date: string | null; detail: string; seq: number | null; unmapped: string | null; updatedAt: string }[] = [];
    for (const b of bills) {
      summary.bills += 1;
      let status: StoredStatus;
      try {
        status = statusFromRows({ id: b.id, billType: b.bill_type, number: b.number, title: b.title, laws: b.laws ?? [] }, byBill.get(b.id) ?? [], results);
      } catch (error) {
        // One bill's surprise mustn't stop the rest; its stored status is left as it was.
        summary.failed += 1;
        if (summary.failedIds.length < 20) summary.failedIds.push(b.id);
        log("warn", "couldn't derive a bill's status; left as stored", { bill: b.id, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      summary.byStage[status.stage] = (summary.byStage[status.stage] ?? 0) + 1;
      counter.add(status.unmapped);
      if (sameStatus(b, status)) continue;
      changed.push({ id: b.id, stage: status.stage, date: status.date, detail: status.detail, seq: status.seq, unmapped: literal(storedUnmapped(status.unmapped)), updatedAt: b.updated_at });
    }
    if (changed.length > 0) {
      // Only rows not stored again since the read: storeBill sets updated_at on every store.
      const written = await sql<{ id: string }[]>`
        update bills set
          status_stage = v.stage, status_date = v.date::date, status_detail = v.detail,
          status_seq = v.seq::smallint, status_unmapped = v.unmapped::text[]
        from (values ${sql(changed.map((c) => [c.id, c.stage, c.date, c.detail, c.seq === null ? null : String(c.seq), c.unmapped, c.updatedAt]))})
          as v (id, stage, date, detail, seq, unmapped, updated_at)
        where bills.id = v.id and bills.updated_at = v.updated_at::timestamptz
        returning bills.id`;
      const writtenIds = new Set(written.map((w) => w.id));
      for (const c of changed) {
        if (!writtenIds.has(c.id)) {
          summary.skipped += 1;
          continue;
        }
        summary.changed += 1;
        if (summary.changedIds.length < 20) summary.changedIds.push(c.id);
        options.onChanged?.(c.id);
      }
    }
    if (bills.length < want) break;
  }
  summary.unmapped = counter.tally();
  if (summary.skipped > 0) log("info", "bill status: bills stored again during the recompute kept their newer status", { skipped: summary.skipped });
  return summary;
}

/**
 * The nightly's recompute, over bills whose actions cite a roll call: summary in
 * sync_runs.summary.bill_status, cache tags for changed bills.
 */
export async function recomputeForRun(ctx: JobContext): Promise<RecomputeSummary> {
  const summary = await recomputeBillStatuses(ctx.sql, { citingVotes: true, onChanged: (id) => addBillTags(ctx, id) });
  ctx.summary.bill_status = summary;
  log(summary.failed > 0 ? "warn" : "info", "bill status recomputed", { bills: summary.bills, changed: summary.changed, skipped: summary.skipped, failed: summary.failed, unmappedBills: summary.unmapped.bills, unmappedActions: summary.unmapped.actions });
  return summary;
}

export interface StageHealSummary {
  /** The cap this night (SELF_HEAL_STAGE_LIMIT); 0 means the self-heal is off. */
  limit: number;
  /** Bills with actions but no stage, before the heal. */
  found: number;
  /** Given a stage. */
  fixed: number;
  /** Stored again by a sync between the read and the write: that store wrote their stage. */
  skipped: number;
  /** Whose stage couldn't be derived (left without one), up to 20 ids. */
  failed: number;
  failedIds: string[];
  /** Still without a stage after the heal: over the cap, failed, or stored meanwhile. */
  remaining: number;
}

/**
 * The nightly's self-heal: gives a stage to bills that have stored actions but none, oldest id
 * first, at most `limit` (SELF_HEAL_STAGE_LIMIT, default 5,000; 0 turns it off). Reads and writes
 * only the database, through the same recompute as the maintenance `status` task: no Congress.gov
 * requests. Summary in sync_runs.summary.stage_heal, cache tags for the bills it fixed.
 */
export async function healUnstagedForRun(ctx: JobContext, limit: number = ctx.env.selfHealStageLimit ?? DEFAULT_SELF_HEAL_STAGE_LIMIT): Promise<StageHealSummary> {
  const found = await countUnstagedBills(ctx.sql);
  let r: RecomputeSummary | null = null;
  if (limit > 0 && found > 0) r = await recomputeBillStatuses(ctx.sql, { unstaged: true, limit, onChanged: (id) => addBillTags(ctx, id) });
  const summary: StageHealSummary = {
    limit,
    found,
    fixed: r?.changed ?? 0,
    skipped: r?.skipped ?? 0,
    failed: r?.failed ?? 0,
    failedIds: r?.failedIds ?? [],
    remaining: r ? await countUnstagedBills(ctx.sql) : found,
  };
  ctx.summary.stage_heal = summary;
  log(summary.failed > 0 || summary.remaining > 0 ? "warn" : "info", "bills with actions but no stage", { ...summary, failedIds: undefined });
  return summary;
}

// ---------------------------------------------------------------------------
// The /law check.
// ---------------------------------------------------------------------------

export interface LawCheck {
  congress: number;
  /** Laws Congress.gov lists for the Congress. */
  listed: number;
  /** Listed laws stored at another stage than became_law (should be none), up to 20, with the count. */
  notBecameLaw: number;
  notBecameLawIds: { id: string; stage: string | null }[];
  /** Listed laws not stored yet (the backfill hasn't reached them), up to 20, with the count. */
  notStored: number;
  notStoredIds: string[];
  requests: number;
}

/**
 * Reads Congress.gov's /law/{congress} list (one request per 250 laws) and reports any law whose
 * stored bill isn't at became_law. A stored bill whose item lists the law is at became_law by
 * deriveBillStatus's own rule, so a mismatch means the stored copy is older than the law.
 */
export async function checkLaws(ctx: JobContext, api: BillApi, congress: number): Promise<LawCheck> {
  const listed: string[] = [];
  let requests = 0;
  for (let offset = 0; ; ) {
    requests += 1;
    const page = parseBillList(await listPage(api, `/law/${congress}`, { offset }));
    listed.push(...page.bills.map((b) => b.id));
    offset += page.bills.length + page.skipped;
    if (page.bills.length + page.skipped === 0 || offset >= page.count) break;
  }
  const ids = [...new Set(listed)];
  const stored = ids.length === 0 ? [] : await ctx.sql<{ id: string; status_stage: string | null }[]>`
    select id, status_stage from bills where id = any(${ids}::text[]) order by id`;
  const storedIds = new Set(stored.map((s) => s.id));
  const wrong = stored.filter((s) => s.status_stage !== "became_law");
  const missing = ids.filter((id) => !storedIds.has(id)).sort();
  const check: LawCheck = {
    congress,
    listed: ids.length,
    notBecameLaw: wrong.length,
    notBecameLawIds: wrong.slice(0, 20).map((s) => ({ id: s.id, stage: s.status_stage })),
    notStored: missing.length,
    notStoredIds: missing.slice(0, 20),
    requests,
  };
  ctx.summary.law_check = check;
  if (check.notBecameLaw > 0) log("warn", "laws whose stored bill isn't at Became law", { ...check });
  else log("info", "law check", { congress, listed: check.listed, notStored: check.notStored });
  return check;
}

/**
 * The bill backfill for one Congress: every bill and resolution of the eight types, read from
 * /bill/{congress}/{type} 250 at a time.
 *
 * - Resumable: the cursor (type, list offset, when the pass started, bills that failed) is saved
 *   after every page, so a run that stops on its budget, time or size limit, or is killed, picks up
 *   at the page it was on. Bills already read in this pass are skipped (bills.fetched_at), so a
 *   page read twice costs one list request.
 * - Guarded: before each page the run checks its time limit and the database size (ctx.guard), and
 *   stops cleanly at either; Congress.gov requests come from the backfill's hourly share of the
 *   ledger (3,500), 4 in flight, about one a second.
 * - Complete: after a type's last page, the stored count is compared with the listing's
 *   pagination.count. The listing's order isn't documented (the real first page was neither by
 *   latest action nor by update date), so bills may move between pages while a pass runs; a type
 *   that comes up short is read once more from the start (only bills not read
 *   in this pass cost anything; bills that failed don't count as missing, they're retried at the
 *   end). Bills updated after the pass started are the 30-minute sync's job.
 * - Failures: bills that couldn't be read are kept in the cursor and tried once more at the end of
 *   the pass; any still failing are reported (the run ends partial, for a person to look at).
 */
import { HOURLY_TOTAL } from "../budget.js";
import { log } from "../log.js";
import type { JobContext } from "../jobs/context.js";
import { createBillApi, type BillApi, type BillApiOptions } from "./api.js";
import { briefBillStats, emptyBillStats, listPage, processBills, type BillStats } from "./ingest.js";
import { BILL_TYPES, parseBillList, type BillType, type ListedBill } from "./parse.js";
import { storedCount } from "./store.js";

export interface BillBackfillCursor {
  congress: number;
  /** When this pass started (ISO); bills read since then are skipped on a resume. */
  passStartedAt: string;
  /** The type being read and the next list offset. */
  type: BillType;
  offset: number;
  /** True while the type is being read a second time because it came up short. */
  sweep: boolean;
  /** pagination.count per type, as last listed. */
  listed: Partial<Record<BillType, number>>;
  /** Stored count per finished type, where it fell short of the listing even after the sweep. */
  short: Partial<Record<BillType, { listed: number; stored: number }>>;
  /** Bills that failed in this pass, retried at its end (at most MAX_FAILED kept). */
  failed: string[];
  done: boolean;
}

const MAX_FAILED = 500;

/** Spreads the backfill's hourly share evenly: 3,600,000 ms / 3,500 requests, about one a second. */
export function backfillPacing(hourlyCap: number): number {
  return Math.floor(3_600_000 / Math.max(1, Math.min(hourlyCap, HOURLY_TOTAL)));
}

export function newBillCursor(congress: number, now: Date): BillBackfillCursor {
  return { congress, passStartedAt: now.toISOString(), type: BILL_TYPES[0], offset: 0, sweep: false, listed: {}, short: {}, failed: [], done: false };
}

/** The saved cursor if it's an unfinished pass of this Congress; otherwise a new pass. */
export function resumeBillCursor(saved: unknown, congress: number, now: Date): BillBackfillCursor {
  const c = saved as Partial<BillBackfillCursor> | null | undefined;
  if (
    c &&
    c.congress === congress &&
    !c.done &&
    typeof c.passStartedAt === "string" &&
    !Number.isNaN(Date.parse(c.passStartedAt)) &&
    (BILL_TYPES as readonly string[]).includes(c.type ?? "") &&
    Number.isInteger(c.offset) &&
    (c.offset ?? -1) >= 0
  ) {
    return { ...newBillCursor(congress, now), ...c, failed: Array.isArray(c.failed) ? c.failed : [], listed: c.listed ?? {}, short: c.short ?? {}, sweep: !!c.sweep } as BillBackfillCursor;
  }
  return newBillCursor(congress, now);
}

export interface BillBackfillOptions {
  /** Saves the cursor (sync_runs.cursor of this run); called after every page. */
  save: (cursor: BillBackfillCursor) => Promise<void>;
  api?: BillApi;
  apiOptions?: BillApiOptions;
}

function parseRef(id: string): ListedBill | null {
  const m = /^(\d+)-([a-z]+)-(\d+)$/.exec(id);
  if (!m || !(BILL_TYPES as readonly string[]).includes(m[2]!)) return null;
  // updateDate is unused: a forced read ignores it.
  return { id, congress: Number(m[1]), billType: m[2] as BillType, number: Number(m[3]), updateDate: "", updateDateIncludingText: null };
}

/**
 * Reads the Congress's bills from the cursor on. Returns the cursor (done once every type is read
 * and the failures retried); throws RunStoppedError on a clean stop, with the cursor already saved.
 */
export async function backfillBills(ctx: JobContext, cursor: BillBackfillCursor, options: BillBackfillOptions): Promise<{ cursor: BillBackfillCursor; stats: BillStats }> {
  const api = options.api ?? createBillApi(ctx, options.apiOptions);
  const stats = emptyBillStats();
  const since = new Date(cursor.passStartedAt);
  const record = () => {
    ctx.summary.bills = { congress: cursor.congress, ...briefBillStats(stats), cursor: { type: cursor.type, offset: cursor.offset, sweep: cursor.sweep, failed: cursor.failed.length } };
  };
  log("info", "bill backfill: starting", { congress: cursor.congress, type: cursor.type, offset: cursor.offset, passStartedAt: cursor.passStartedAt });
  // Saved at once, so a run stopped inside its first page still resumes this pass (its start time).
  await options.save(cursor);

  try {
    for (let t = BILL_TYPES.indexOf(cursor.type); t < BILL_TYPES.length; t++) {
      const type = BILL_TYPES[t]!;
      if (cursor.type !== type) Object.assign(cursor, { type, offset: 0, sweep: false });
      for (;;) {
        await ctx.guard.checkpoint();
        const page = parseBillList(await listPage(api, `/bill/${cursor.congress}/${type}`, { offset: cursor.offset }));
        cursor.listed[type] = page.count;
        await processBills(ctx, api, page.bills, stats, { since });
        const failedNow = stats.failed.filter((id) => !cursor.failed.includes(id));
        cursor.failed = [...cursor.failed, ...failedNow].slice(0, MAX_FAILED);
        cursor.offset += page.bills.length + page.skipped;
        const finished = page.bills.length + page.skipped === 0 || cursor.offset >= page.count;
        if (!finished) {
          await options.save(cursor);
          record();
          continue;
        }
        const stored = await storedCount(ctx.sql, cursor.congress, type);
        // Bills that failed are retried at the end of the pass; reading the listing again won't help them.
        const failedHere = cursor.failed.filter((id) => id.startsWith(`${cursor.congress}-${type}-`)).length;
        if (stored + failedHere < page.count && !cursor.sweep) {
          log("warn", "bill backfill: fewer stored than listed; reading the type once more", { type, listed: page.count, stored, failed: failedHere });
          Object.assign(cursor, { offset: 0, sweep: true });
          await options.save(cursor);
          continue;
        }
        if (stored + failedHere < page.count) cursor.short[type] = { listed: page.count, stored };
        else delete cursor.short[type];
        break;
      }
      if (t + 1 < BILL_TYPES.length) Object.assign(cursor, { type: BILL_TYPES[t + 1], offset: 0, sweep: false });
      await options.save(cursor);
      record();
    }

    // The pass is read; retry what failed, once.
    if (cursor.failed.length > 0) {
      await ctx.guard.checkpoint();
      const retry = cursor.failed.map(parseRef).filter((r): r is ListedBill => r !== null);
      const before = stats.failed.length;
      await processBills(ctx, api, retry, stats, { since, force: true });
      const stillFailing = stats.failed.slice(before);
      cursor.failed = stillFailing;
      if (stillFailing.length > 0) {
        // Reported as skipped: the run ends partial with them listed, for a person to look at.
        ctx.fetchFailures.push(...stillFailing.map((id) => `bill ${id}`));
      }
    }
    cursor.done = true;
    await options.save(cursor);
    log("info", "bill backfill: pass done", { congress: cursor.congress, listed: cursor.listed, short: cursor.short, failed: cursor.failed, ...briefBillStats(stats) });
    return { cursor, stats };
  } finally {
    record();
  }
}

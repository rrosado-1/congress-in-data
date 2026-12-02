/**
 * Bills in the 30-minute sync: /bill?fromDateTime={watermark - 1h}&toDateTime={now}, every page,
 * then each listed bill of the 119th Congress or later that changed (see needsFetch).
 *
 * - Watermark: the newest updateDate actually processed (the items' timestamps, never past the
 *   window's end), saved in sync_runs.cursor.bills, not the run's start time. The listing gives
 *   only dates and its order isn't documented, so every page of the window is read. The filter
 *   takes YYYY-MM-DDTHH:MM:SSZ (checked on a real response: pagination.next keeps it).
 * - Bills of earlier Congresses are listed too (the real sample was all 117th) and skipped.
 * - Because listings give only the day, a bill listed in two overlapping windows is read twice;
 *   the second time its item still has the stored updateDate and only the item is read.
 * - A run that stops on its request budget (700 a run) or the hourly quota keeps its window in the
 *   cursor, and the next run reads the same window again: bills already read since the window's end
 *   cost nothing more, so it picks up where it stopped. Only a finished window moves the watermark.
 * - The listing's updateDateIncludingText also moves when only the bill's text changes; no text
 *   is stored, so such a bill is read once more for nothing (see needsFetch).
 */
import { log } from "../log.js";
import type { JobContext } from "../jobs/context.js";
import { createBillApi, type BillApi } from "./api.js";
import { briefBillStats, emptyBillStats, listPage, processBills, type BillStats } from "./ingest.js";
import { hasTime, instantOf, parseBillList } from "./parse.js";

/** Bills of earlier Congresses aren't stored; their updates in the listing are skipped. */
export const FIRST_BILL_CONGRESS = 119;
/** The window starts this long before the watermark, for updates Congress.gov lists late. */
export const WATERMARK_OVERLAP_MS = 3600_000;

export interface IncrementalBillCursor {
  /** Newest updateDate processed by a finished window (ISO), or null before the first one. */
  watermark: string | null;
  /** The window being read; kept until every page of it is done. */
  window: { from: string; to: string } | null;
}

export function readIncrementalCursor(saved: unknown): IncrementalBillCursor {
  const c = (saved as { bills?: Partial<IncrementalBillCursor> } | null)?.bills;
  const iso = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);
  const window = c?.window && iso(c.window.from) && iso(c.window.to) ? { from: c.window.from, to: c.window.to } : null;
  return { watermark: iso(c?.watermark), window };
}

/** The window to read: the unfinished one, else from the watermark (less the overlap) to now. */
export function nextWindow(cursor: IncrementalBillCursor, now: Date): { from: string; to: string } {
  if (cursor.window) return cursor.window;
  const base = cursor.watermark ? Date.parse(cursor.watermark) : now.getTime();
  return { from: new Date(base - WATERMARK_OVERLAP_MS).toISOString(), to: now.toISOString() };
}

/** Congress.gov's fromDateTime/toDateTime format: YYYY-MM-DDTHH:MM:SSZ, no milliseconds. */
export function apiDateTime(iso: string): string {
  return new Date(iso).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export interface IncrementalBillsOptions {
  /** Saves the cursor (this run's sync_runs.cursor) when the window starts and after each page. */
  save: (cursor: IncrementalBillCursor) => Promise<void>;
  api?: BillApi;
}

export async function syncRecentBills(ctx: JobContext, saved: IncrementalBillCursor, options: IncrementalBillsOptions): Promise<{ cursor: IncrementalBillCursor; stats: BillStats }> {
  const api = options.api ?? createBillApi(ctx);
  const window = nextWindow(saved, ctx.now());
  const cursor: IncrementalBillCursor = { watermark: saved.watermark, window };
  await options.save(cursor);
  const stats = emptyBillStats();
  const since = new Date(window.to);
  let newest: number | null = null;
  const note = (iso: string | null) => {
    const t = iso ? instantOf(iso)?.getTime() : undefined;
    if (t !== undefined && (newest === null || t > newest)) newest = t;
  };

  try {
    for (let offset = 0; ; ) {
      const page = parseBillList(
        await listPage(api, "/bill", { fromDateTime: apiDateTime(window.from), toDateTime: apiDateTime(window.to), offset }),
      );
      const updated = await processBills(ctx, api, page.bills, stats, { since, minCongress: FIRST_BILL_CONGRESS });
      for (const b of page.bills) {
        // The item's updateDate when we have it; else a listed timestamp (a bare date says too little).
        note(updated.get(b.id) ?? null);
        if (!updated.has(b.id) && hasTime(b.updateDate)) note(b.updateDate);
      }
      offset += page.bills.length + page.skipped;
      if (page.bills.length + page.skipped === 0 || offset >= page.count) break;
    }
    // Finished: the watermark moves to the newest update seen, never past the window's end or back.
    const to = Date.parse(window.to);
    const floor = saved.watermark ? Date.parse(saved.watermark) : Date.parse(window.from) + WATERMARK_OVERLAP_MS;
    const mark = Math.max(floor, Math.min(newest ?? floor, to));
    cursor.watermark = new Date(mark).toISOString();
    cursor.window = null;
    await options.save(cursor);
    if (stats.listed > 0) log("info", "incremental: bills", { window, ...briefBillStats(stats) });
    return { cursor, stats };
  } finally {
    ctx.summary.bills = { window, ...briefBillStats(stats) };
  }
}

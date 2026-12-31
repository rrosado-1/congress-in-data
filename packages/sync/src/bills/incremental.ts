/**
 * Bills in the 30-minute sync: for each Congress from the 119th to the current one,
 * /bill/{congress}?fromDateTime={watermark - 1h}&toDateTime={now}, read in time slices that each
 * fit on one page, then each listed bill that changed (see needsFetch). Bills that failed are
 * retried on later runs.
 *
 * - Watermark: the newest updateDate actually processed (the items' timestamps, never past the
 *   window's end), saved in sync_runs.cursor.bills, not the run's start time. The filter
 *   takes YYYY-MM-DDTHH:MM:SSZ (checked on a real response: pagination.next keeps it).
 * - Slices, not offsets: a listing's order can differ from one page to the next, so a second page
 *   can repeat bills of the first and miss others. (Inferred from the runs: until Dec 31, 2026,
 *   later pages were read by offset and checked against the page before. From Dec 17 the check
 *   failed on nearly every run, the same way each time, on windows with more than a page of bills,
 *   and the window stayed unfinished for two weeks.) A listing that counts more bills than a page
 *   holds is asked for again with half the time span, until one page holds the whole slice; the
 *   next slice starts where it ended, less a second. Only a slice of MIN_SLICE_MS that still
 *   doesn't fit is read by offset (see readCrowdedSlice). Congress.gov's count can be higher than
 *   what it lists (seen on its committee lists), so a short page isn't split if the count fits on
 *   one: the rest is asked for once, and the slice is split only if there is any.
 * - Congresses: the 119th always (laws and late corrections keep coming after it ends), and the
 *   120th from January 3, 2027, when sessions.ts makes it current. Fixed per window. While no bill
 *   of a later Congress is stored, its listing is read from its January 3, and a 404 means
 *   Congress.gov doesn't list it yet. Once it has bills, a 404 is an error and keeps the window.
 * - The cursor is saved when the window starts and after every slice, with the time read up to and
 *   the newest update seen so far. A run that stops (its request budget of 700, the hourly quota,
 *   the bill step's 15 minutes) keeps its window, and the next run goes on from the last finished
 *   slice: bills of the slice it stopped in that were read since the window's end are skipped
 *   without a request. A bill that changes again after the window's end leaves the listing; it's
 *   in the next window. Only a finished window moves the watermark.
 * - Because listings give only the day, a bill listed in two overlapping windows is read twice;
 *   the second time its item still has the stored updateDate and only the item is read.
 * - A bill that fails (an HTTP error after the retries, a response that doesn't parse, a row the
 *   database refuses) is kept in cursor.retry and read again, whole, at the start of each later
 *   run, up to MAX_BILL_TRIES tries. Every run it fails in lists it in fetchFailures (the run ends
 *   partial); after the last try it's dropped from the cursor and listed as given up, as is a bill
 *   that doesn't fit in the retry list (MAX_RETRY_KEPT).
 * - The bill step stops itself after BILL_STEP_MS, so it can't hold the sync's concurrency group
 *   past the next vote run; that's a clean stop (time_limit), with the window kept.
 * - The listing's updateDateIncludingText also moves when only the bill's text changes; no text
 *   is stored, so such a bill is read once more for nothing (see needsFetch).
 */
import { RunStoppedError } from "../budget.js";
import { MAX_PAGE_SIZE } from "../congress-gov/client.js";
import { log } from "../log.js";
import { planVoteSync } from "../sessions.js";
import type { JobContext } from "../jobs/context.js";
import { congressStartYear } from "../normalize.js";
import { CongressGovHttpError, createBillApi, type BillApi } from "./api.js";
import { briefBillStats, checkDeadline, emptyBillStats, listPage, processBills, refFromId, type BillStats } from "./ingest.js";
import { hasTime, instantOf, parseBillList, type BillListPage, type ListedBill } from "./parse.js";

/** The first Congress whose bills are stored. */
export const FIRST_BILL_CONGRESS = 119;
/** The window starts this long before the watermark, for updates Congress.gov lists late. */
export const WATERMARK_OVERLAP_MS = 3600_000;
/** The bill step's time limit within one 30-minute run. */
export const BILL_STEP_MS = 15 * 60_000;
/** A failed bill is read again on this many runs at most (about 6 hours), then given up. */
export const MAX_BILL_TRIES = 12;
/** The shortest time slice of a listing; one that still has more bills than a page is read by offset. */
export const MIN_SLICE_MS = 2_000;
/** Each slice after the first starts this long before the last one's end, whether or not the filter includes its ends. */
const SLICE_OVERLAP_MS = 1_000;
/** Times a crowded slice is read by offset before what's still unseen is reported and left. */
const CROWDED_SLICE_READS = 3;
/** Failed bills kept for retry; one that doesn't fit is given up (and listed as such). */
export const MAX_RETRY_KEPT = 200;

export interface BillWindow {
  from: string;
  to: string;
  /** The Congresses listed, in order (fixed when the window starts). */
  congresses: number[];
  /** The listing being read (index into congresses). */
  congressIndex: number;
  /** That listing is read up to here (ISO); null before its first slice. */
  readTo: string | null;
  /** The newest update seen in the slices already read (ISO), or null. */
  newest: string | null;
}

export interface RetryBill {
  id: string;
  /** Runs it has failed in so far. */
  tries: number;
}

export interface IncrementalBillCursor {
  /** Newest updateDate processed by a finished window (ISO), or null before the first one. */
  watermark: string | null;
  /** The window being read; kept until every listing in it is read to the end. */
  window: BillWindow | null;
  /** Bills that failed, read again at the start of the next runs. */
  retry: RetryBill[];
}

const isIso = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

export function readIncrementalCursor(saved: unknown): IncrementalBillCursor {
  const c = (saved as { bills?: Record<string, unknown> } | null)?.bills;
  const w = c?.window as Partial<BillWindow> | null | undefined;
  let window: BillWindow | null = null;
  if (w && isIso(w.from) && isIso(w.to)) {
    // A window saved without its position (or with a malformed one) is read from its start.
    const congresses = Array.isArray(w.congresses) && w.congresses.length > 0 && w.congresses.every(isCount) ? w.congresses : [];
    const placed = congresses.length > 0 && isCount(w.congressIndex) && w.congressIndex <= congresses.length;
    window = {
      from: w.from,
      to: w.to,
      congresses,
      congressIndex: placed ? w.congressIndex! : 0,
      // A window saved before Dec 31, 2026 has a page offset instead: its listing is read from the start.
      readTo: placed && isIso(w.readTo) ? w.readTo : null,
      newest: placed && isIso(w.newest) ? w.newest : null,
    };
  }
  const retry = (Array.isArray(c?.retry) ? c.retry : [])
    .filter((r): r is RetryBill => !!r && typeof r === "object" && refFromId(String((r as RetryBill).id)) !== null && isCount((r as RetryBill).tries))
    .map((r) => ({ id: r.id, tries: r.tries }));
  return { watermark: isIso(c?.watermark) ? c.watermark : null, window, retry };
}

/** The Congresses whose bills the 30-minute sync lists: the 119th to the current one. */
export function billCongresses(now: Date): number[] {
  const current = planVoteSync(now).sessions[0]!.congress;
  const out: number[] = [];
  for (let c = FIRST_BILL_CONGRESS; c <= current; c++) out.push(c);
  return out;
}

/**
 * The window to read: the unfinished one, from where it stopped, else from the watermark (less
 * the overlap) to now.
 */
export function nextWindow(cursor: Pick<IncrementalBillCursor, "watermark" | "window">, now: Date): BillWindow {
  if (cursor.window) {
    if (cursor.window.congresses.length > 0) return { ...cursor.window, congresses: [...cursor.window.congresses] };
    return { ...cursor.window, congresses: billCongresses(now), congressIndex: 0, readTo: null, newest: null };
  }
  const base = cursor.watermark ? Date.parse(cursor.watermark) : now.getTime();
  return { from: new Date(base - WATERMARK_OVERLAP_MS).toISOString(), to: now.toISOString(), congresses: billCongresses(now), congressIndex: 0, readTo: null, newest: null };
}

/** Congress.gov's fromDateTime/toDateTime format: YYYY-MM-DDTHH:MM:SSZ, no milliseconds. */
export function apiDateTime(iso: string): string {
  return new Date(iso).toISOString().replace(/\.\d{3}Z$/, "Z");
}

const wholeSecond = (iso: string) => Math.floor(Date.parse(iso) / 1000) * 1000;

/** Whether any bill of a Congress is stored. */
async function hasBills(ctx: JobContext, congress: number): Promise<boolean> {
  const [row] = await ctx.sql<{ stored: boolean }[]>`select exists (select 1 from bills where congress = ${congress}) as stored`;
  return row?.stored ?? false;
}

/**
 * Where a listing's first slice starts: the window's start, or, for a Congress after the first
 * with no bills stored yet, its January 3 if that's earlier (its first bills may be listed late).
 */
async function listingStart(ctx: JobContext, congress: number, from: string): Promise<string> {
  if (congress === FIRST_BILL_CONGRESS) return from;
  const began = Date.UTC(congressStartYear(congress), 0, 3);
  if (began >= Date.parse(from) || (await hasBills(ctx, congress))) return from;
  return new Date(began).toISOString();
}

export interface IncrementalBillsOptions {
  /** Saves the cursor (this run's sync_runs.cursor) when the window starts and after each slice. */
  save: (cursor: IncrementalBillCursor) => Promise<void>;
  api?: BillApi;
  /** The bill step's time limit (BILL_STEP_MS). */
  timeLimitMs?: number;
  /** Failed bills kept for retry (MAX_RETRY_KEPT). */
  maxRetryKept?: number;
  /** The most bills a listing page holds (MAX_PAGE_SIZE); tests use less. */
  pageSize?: number;
}

export async function syncRecentBills(ctx: JobContext, saved: IncrementalBillCursor, options: IncrementalBillsOptions): Promise<{ cursor: IncrementalBillCursor; stats: BillStats }> {
  const deadline = ctx.now().getTime() + (options.timeLimitMs ?? BILL_STEP_MS);
  // The deadline also stops a bill's remaining request attempts, not only new bills.
  const api = options.api ?? createBillApi(ctx, { deadline });
  const window = nextWindow(saved, ctx.now());
  const cursor: IncrementalBillCursor = { watermark: saved.watermark, window, retry: saved.retry.map((r) => ({ ...r })) };
  const stats = emptyBillStats();
  const since = new Date(window.to);

  // How each bill read went this run; cursor.retry is rebuilt from it before every save.
  const results = new Map<string, boolean>();
  const onResult = (id: string, ok: boolean) => {
    if (results.get(id) !== true || ok) results.set(id, ok);
  };
  const tries = new Map(saved.retry.map((r) => [r.id, r.tries]));
  const gaveUp: string[] = [];
  /** Failed bills that didn't fit in the retry list. */
  const listFull: string[] = [];
  const pageSize = options.pageSize ?? MAX_PAGE_SIZE;
  /** Listings that counted more bills than Congress.gov would show. */
  let shortListings = 0;
  const maxKept = options.maxRetryKept ?? MAX_RETRY_KEPT;
  const updateRetry = () => {
    gaveUp.length = 0;
    listFull.length = 0;
    const next: RetryBill[] = [];
    for (const [id, n] of tries) {
      const ok = results.get(id);
      if (ok === true) continue;
      if (ok === false && n + 1 >= MAX_BILL_TRIES) gaveUp.push(id);
      else next.push({ id, tries: ok === false ? n + 1 : n });
    }
    for (const [id, ok] of results) if (!ok && !tries.has(id)) next.push({ id, tries: 1 });
    cursor.retry = next.slice(0, maxKept);
    listFull.push(...next.slice(maxKept).map((r) => r.id));
  };
  const save = async () => {
    updateRetry();
    await options.save(cursor);
  };
  let newest = window.newest === null ? null : Date.parse(window.newest);
  const note = (iso: string | null) => {
    const t = iso ? instantOf(iso)?.getTime() : undefined;
    if (t !== undefined && (newest === null || t > newest)) newest = t;
  };

  await save();
  try {
    // Earlier failures first, whole (force): they're few, and each is owed a read.
    const retries = saved.retry.map((r) => refFromId(r.id)).filter((r): r is ListedBill => r !== null);
    if (retries.length > 0) {
      checkDeadline(ctx, deadline, "the bill step");
      await processBills(ctx, api, retries, stats, { since: null, force: true, deadline, onResult });
      await save();
    }

    const read = async (page: BillListPage) => {
      const updated = await processBills(ctx, api, page.bills, stats, { since, minCongress: FIRST_BILL_CONGRESS, deadline, onResult });
      for (const b of page.bills) {
        // The item's updateDate when we have it; else a listed timestamp (a bare date says too little).
        note(updated.get(b.id) ?? null);
        if (!updated.has(b.id) && hasTime(b.updateDate)) note(b.updateDate);
      }
      window.newest = newest === null ? null : new Date(newest).toISOString();
    };
    /** One page of a slice; null when Congress.gov doesn't list this Congress yet (a 404, and none of its bills stored). */
    const list = async (congress: number, start: number, end: number, offset = 0): Promise<BillListPage | null> => {
      checkDeadline(ctx, deadline, "the bill step");
      const query = { fromDateTime: apiDateTime(new Date(start).toISOString()), toDateTime: apiDateTime(new Date(end).toISOString()), offset };
      try {
        return parseBillList(await listPage(api, `/bill/${congress}`, query));
      } catch (error) {
        const notFound = error instanceof CongressGovHttpError && error.status === 404;
        // A bill waiting for a retry was listed, so its Congress is too.
        const known = async () => cursor.retry.some((r) => r.id.startsWith(`${congress}-`)) || (await hasBills(ctx, congress));
        if (notFound && congress !== FIRST_BILL_CONGRESS && !(await known())) return null;
        throw error;
      }
    };
    /** Whether a slice's first page shows all of its bills (see the note on counts at the top). */
    const isWhole = async (congress: number, start: number, end: number, page: BillListPage): Promise<boolean> => {
      const shown = page.bills.length + page.skipped;
      if (shown >= page.count) return true;
      if (page.count > pageSize) return false;
      const rest = await list(congress, start, end, shown);
      if (rest !== null && rest.bills.length + rest.skipped > 0) return false;
      shortListings += 1;
      return true;
    };
    /**
     * A MIN_SLICE_MS slice with more bills than a page: every page by offset, again until as many
     * different bills were seen as the listing counts. What stays unseen is reported and left,
     * so one such slice can't hold up every later bill.
     */
    const readCrowdedSlice = async (congress: number, start: number, end: number): Promise<void> => {
      const seen = new Set<string>();
      let count = 0;
      for (let round = 0; round < CROWDED_SLICE_READS; round++) {
        let skipped = 0;
        for (let offset = 0; ; ) {
          const page = await list(congress, start, end, offset);
          if (page === null) return;
          await read({ ...page, bills: page.bills.filter((b) => !seen.has(b.id)) });
          for (const b of page.bills) seen.add(b.id);
          count = page.count;
          skipped += page.skipped;
          offset += page.bills.length + page.skipped;
          if (page.bills.length + page.skipped === 0 || offset >= page.count) break;
        }
        if (seen.size + skipped >= count) return;
      }
      const at = apiDateTime(new Date(start).toISOString());
      log("warn", "incremental: a crowded moment's bills couldn't all be listed; going on", { congress, at, listed: count, seen: seen.size });
      ctx.fetchFailures.push(`${count - seen.size} of ${count} bills listed for Congress ${congress} at ${at}`);
    };

    const end = wholeSecond(window.to);
    while (window.congressIndex < window.congresses.length) {
      const congress = window.congresses[window.congressIndex]!;
      if (window.readTo === null) {
        window.readTo = await listingStart(ctx, congress, window.from);
        await save();
      }
      let start = Math.min(wholeSecond(window.readTo), end);
      let sliceEnd = end;
      for (;;) {
        const page = await list(congress, start, sliceEnd);
        if (page === null) {
          log("info", "incremental: Congress.gov doesn't list this Congress's bills yet", { congress });
          break;
        }
        const whole = await isWhole(congress, start, sliceEnd, page);
        const span = sliceEnd - start;
        if (!whole && span > MIN_SLICE_MS) {
          sliceEnd = start + Math.max(MIN_SLICE_MS, Math.floor(span / 2000) * 1000);
          continue;
        }
        if (whole) await read(page);
        else await readCrowdedSlice(congress, start, sliceEnd);
        if (sliceEnd >= end) break;
        start = sliceEnd - SLICE_OVERLAP_MS;
        window.readTo = new Date(start).toISOString();
        await save();
        // Bills come in bursts: after a slice that fits, try one twice as long.
        sliceEnd = Math.min(end, start + 2 * span);
      }
      window.congressIndex += 1;
      window.readTo = null;
      await save();
    }
    // Finished: the watermark moves to the newest update seen, never past the window's end or back.
    const to = Date.parse(window.to);
    const floor = saved.watermark ? Date.parse(saved.watermark) : Date.parse(window.from) + WATERMARK_OVERLAP_MS;
    const mark = Math.max(floor, Math.min(newest ?? floor, to));
    cursor.watermark = new Date(mark).toISOString();
    cursor.window = null;
    await save();
    if (stats.listed > 0 || retries.length > 0) log("info", "incremental: bills", { window: { from: window.from, to: window.to }, ...briefBillStats(stats) });
    return { cursor, stats };
  } catch (error) {
    // Keep what this run learned about failed bills, whatever stopped it (the window stays as saved).
    try {
      await save();
    } catch (saveError) {
      log("warn", "couldn't save the bill cursor after a stop", { error: saveError instanceof Error ? saveError.message : String(saveError) });
    }
    if (error instanceof RunStoppedError) log("info", "incremental: bills stopped; the window is kept", { reason: error.reason, ...briefBillStats(stats) });
    throw error;
  } finally {
    updateRetry();
    const failedNow = [...results].filter(([, ok]) => !ok).map(([id]) => id);
    const label = (id: string) =>
      gaveUp.includes(id) ? `bill ${id} (given up after ${MAX_BILL_TRIES} tries)` : listFull.includes(id) ? `bill ${id} (given up: retry list full)` : `bill ${id}`;
    // A failed bill makes the run partial and is listed; it's retried next run unless given up.
    ctx.fetchFailures.push(...failedNow.map(label), ...listFull.filter((id) => !failedNow.includes(id)).map(label));
    ctx.summary.bills = {
      window: { from: window.from, to: window.to, congresses: window.congresses },
      ...briefBillStats(stats),
      retry: cursor.retry.length,
      ...(shortListings > 0 ? { shortListings } : {}),
      ...(gaveUp.length + listFull.length > 0 ? { gaveUp: [...gaveUp, ...listFull] } : {}),
    };
  }
}

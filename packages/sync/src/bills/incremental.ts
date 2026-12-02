/**
 * Bills in the 30-minute sync: for each Congress from the 119th to the current one,
 * /bill/{congress}?fromDateTime={watermark - 1h}&toDateTime={now}, every page, then each listed
 * bill that changed (see needsFetch). Bills that failed are retried on later runs.
 *
 * - Watermark: the newest updateDate actually processed (the items' timestamps, never past the
 *   window's end), saved in sync_runs.cursor.bills, not the run's start time. The listing gives
 *   only dates and its order isn't documented, so every page of the window is read. The filter
 *   takes YYYY-MM-DDTHH:MM:SSZ (checked on a real response: pagination.next keeps it).
 * - Congresses: the 119th always (laws and late corrections keep coming after it ends), and the
 *   120th from January 3, 2027, when sessions.ts makes it current. Fixed per window.
 * - The cursor is saved when the window starts and after every page, with the listing reached and
 *   the newest update seen so far. A run that stops (its request budget of 700, the hourly quota,
 *   the bill step's 15 minutes) keeps its window, and the next run reads the listing it stopped in
 *   again from its first page: bills already read since the window's end are skipped without a
 *   request, so only the listing pages are paid twice. It doesn't go on from the saved offset,
 *   because the window's entries move: a bill listed in it that changes again after the window's
 *   end leaves the listing, every later entry moves up one place, and an offset would skip one.
 *   Within a run, each later page of a listing starts one entry early, on the last entry already
 *   read, so a move shows even when an entry leaves and another arrives and the count stays the
 *   same. When that entry isn't the first on the page, the listing is read again from its start,
 *   once a run; a second move in the same run stops it cleanly (time_limit), with the window kept
 *   for the next run. Only a finished window moves the watermark.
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
import { log } from "../log.js";
import { planVoteSync } from "../sessions.js";
import type { JobContext } from "../jobs/context.js";
import { createBillApi, type BillApi } from "./api.js";
import { briefBillStats, checkDeadline, emptyBillStats, listPage, processBills, refFromId, type BillStats } from "./ingest.js";
import { hasTime, instantOf, parseBillList, type ListedBill } from "./parse.js";

/** The first Congress whose bills are stored. */
export const FIRST_BILL_CONGRESS = 119;
/** The window starts this long before the watermark, for updates Congress.gov lists late. */
export const WATERMARK_OVERLAP_MS = 3600_000;
/** The bill step's time limit within one 30-minute run. */
export const BILL_STEP_MS = 15 * 60_000;
/** A failed bill is read again on this many runs at most (about 6 hours), then given up. */
export const MAX_BILL_TRIES = 12;
/** Failed bills kept for retry; one that doesn't fit is given up (and listed as such). */
export const MAX_RETRY_KEPT = 200;

export interface BillWindow {
  from: string;
  to: string;
  /** The Congresses listed, in order (fixed when the window starts). */
  congresses: number[];
  /**
   * Where the reading is: the listing (index into congresses), and the next offset in it within
   * this run. A resumed window starts that listing again at offset 0 (see nextWindow).
   */
  congressIndex: number;
  offset: number;
  /** The newest update seen on the pages already read (ISO), or null. */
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
  /** The window being read; kept until every page of it is done. */
  window: BillWindow | null;
  /** Bills that failed, read again at the start of the next runs. */
  retry: RetryBill[];
}

/** A listing entry's identity (Congress, type, number), to check where a page starts. */
function listingKey(entry: unknown): string {
  const e = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
  return `${String(e.congress)}-${String(e.type ?? "").toLowerCase()}-${String(e.number)}`;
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
    const placed = congresses.length > 0 && isCount(w.congressIndex) && w.congressIndex <= congresses.length && isCount(w.offset);
    window = {
      from: w.from,
      to: w.to,
      congresses,
      congressIndex: placed ? w.congressIndex! : 0,
      offset: placed ? w.offset! : 0,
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
 * The window to read: the unfinished one, else from the watermark (less the overlap) to now. An
 * unfinished window goes on at the listing it stopped in, from that listing's first page.
 */
export function nextWindow(cursor: Pick<IncrementalBillCursor, "watermark" | "window">, now: Date): BillWindow {
  if (cursor.window) {
    if (cursor.window.congresses.length > 0) return { ...cursor.window, congresses: [...cursor.window.congresses], offset: 0 };
    return { ...cursor.window, congresses: billCongresses(now), congressIndex: 0, offset: 0, newest: null };
  }
  const base = cursor.watermark ? Date.parse(cursor.watermark) : now.getTime();
  return { from: new Date(base - WATERMARK_OVERLAP_MS).toISOString(), to: now.toISOString(), congresses: billCongresses(now), congressIndex: 0, offset: 0, newest: null };
}

/** Congress.gov's fromDateTime/toDateTime format: YYYY-MM-DDTHH:MM:SSZ, no milliseconds. */
export function apiDateTime(iso: string): string {
  return new Date(iso).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export interface IncrementalBillsOptions {
  /** Saves the cursor (this run's sync_runs.cursor) when the window starts and after each page. */
  save: (cursor: IncrementalBillCursor) => Promise<void>;
  api?: BillApi;
  /** The bill step's time limit (BILL_STEP_MS). */
  timeLimitMs?: number;
  /** Failed bills kept for retry (MAX_RETRY_KEPT). */
  maxRetryKept?: number;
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

    // The last entry read in the current listing this run, and whether a listing was read again already.
    let lastKey: string | null = null;
    let reread = false;
    while (window.congressIndex < window.congresses.length) {
      checkDeadline(ctx, deadline, "the bill step");
      const congress = window.congresses[window.congressIndex]!;
      // A later page starts on the last entry already read, to see whether the listing moved under us.
      const overlap = window.offset > 0 && lastKey !== null ? 1 : 0;
      const json = await listPage(api, `/bill/${congress}`, { fromDateTime: apiDateTime(window.from), toDateTime: apiDateTime(window.to), offset: window.offset - overlap });
      const entries: unknown[] = Array.isArray(json.bills) ? json.bills : [];
      if (overlap === 1 && (entries.length === 0 || listingKey(entries[0]) !== lastKey)) {
        // Entries came or went before this page, so the offsets moved and a bill could be skipped.
        if (reread) {
          log("warn", "incremental: a bill listing moved again while it was read; stopping, the window is kept", { congress, offset: window.offset });
          throw new RunStoppedError("time_limit", `the /bill/${congress} listing kept moving while it was read; the next run reads it again`);
        }
        log("info", "incremental: a bill listing moved while it was read; reading it again", { congress, offset: window.offset });
        reread = true;
        lastKey = null;
        window.offset = 0;
        await save();
        continue;
      }
      const fresh = entries.slice(overlap);
      const page = parseBillList(overlap === 1 ? { ...json, bills: fresh } : json);
      const updated = await processBills(ctx, api, page.bills, stats, { since, minCongress: FIRST_BILL_CONGRESS, deadline, onResult });
      for (const b of page.bills) {
        // The item's updateDate when we have it; else a listed timestamp (a bare date says too little).
        note(updated.get(b.id) ?? null);
        if (!updated.has(b.id) && hasTime(b.updateDate)) note(b.updateDate);
      }
      window.newest = newest === null ? null : new Date(newest).toISOString();
      window.offset += fresh.length;
      if (fresh.length > 0) lastKey = listingKey(fresh[fresh.length - 1]);
      if (fresh.length === 0 || window.offset >= page.count) {
        window.congressIndex += 1;
        window.offset = 0;
        lastKey = null;
      }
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
      ...(gaveUp.length + listFull.length > 0 ? { gaveUp: [...gaveUp, ...listFull] } : {}),
    };
  }
}

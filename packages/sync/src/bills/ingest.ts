/**
 * Reading bills from Congress.gov and storing them: shared by the backfill and the 30-minute sync.
 *
 * A bill costs one request for the item, plus one per page (250) of each list the item says isn't
 * empty: actions (every bill has at least one), cosponsors, committees. Subjects aren't read (see
 * the plan's Choices: CRS subjects skipped for now). About 3 to 4 requests a bill.
 *
 * Listings give only the day a bill changed, so a bill can be listed again after it was read (the
 * 30-minute sync's windows overlap by an hour). The item's updateDate is a timestamp: when it's
 * the one already stored, the stored lists are that version and only the item is read.
 */
import { RunStoppedError } from "../budget.js";
import { isNoAnswerError } from "../http.js";
import { MAX_PAGE_SIZE } from "../congress-gov/client.js";
import { log } from "../log.js";
import type { JobContext } from "../jobs/context.js";
import type { BillApi } from "./api.js";
import {
  BILL_TYPES,
  dedupeCosponsors,
  hasTime,
  instantOf,
  orderActions,
  parseActionsPage,
  parseBillItem,
  parseCommitteesPage,
  parseCosponsorsPage,
  type BillCommitteeRow,
  type BillType,
  type Json,
  type ListedBill,
  type ParsedAction,
  type ParsedBill,
  type ParsedCosponsor,
} from "./parse.js";
import { fetchStates, storeBill, touchBill, type FetchedBill, type StoredFetchState } from "./store.js";

/** Bills read at once; the API's own gate keeps requests in flight at 4 either way. */
export const BILL_WORKERS = 4;
/**
 * A run that keeps failing on bills (a changed response shape, a database problem) stops instead of
 * spending its budget on more failures.
 */
export const MAX_FAILURES_PER_RUN = 50;

/**
 * Thrown when a run reaches MAX_FAILURES_PER_RUN. noAnswer is true when every one of those bills
 * failed because Congress.gov didn't answer (see isNoAnswerError), so the backfill can stop cleanly
 * and resume later instead of failing.
 */
export class TooManyBillFailuresError extends Error {
  constructor(
    message: string,
    readonly noAnswer: boolean,
  ) {
    super(message);
    this.name = "TooManyBillFailuresError";
  }
}
/** Individual bill:{id} cache tags per run; past this only "bills" is sent. */
export const MAX_BILL_TAGS = 1_000;
/**
 * A bare-date updateDate D says the bill last changed some time on D; a copy read after D was over
 * (with this margin for time zones) is that version.
 */
const DATE_ONLY_MARGIN_MS = (24 + 6) * 3600_000;
/** Allowance for Congress.gov's clock running behind ours when comparing its timestamps with our read times. */
export const CLOCK_MARGIN_MS = 5 * 60_000;

export interface BillStats {
  listed: number;
  skipped: number;
  /** Items read and found unchanged (same updateDate as stored): one request, lists not read. */
  unchanged: number;
  fetched: number;
  written: number;
  /** Fetched, but the stored copy was newer (another job got there first). */
  stale: number;
  requests: number;
  /** Bills that couldn't be read or stored, by ID. */
  failed: string[];
  /** The same action recorded twice by one source system, stored once. */
  duplicateActions: number;
  /** Bills whose actions list came back shorter than the item's count. */
  shortActions: string[];
  /** Actions listed without text and committee activities listed without a date: left out, the bill still stored. */
  incompleteEntries: number;
  /** Written bills with actions the status patterns couldn't place (bills.status_unmapped), and those actions. */
  unmappedBills: number;
  unmappedActions: number;
  /** Of `failed`, the bills Congress.gov never answered for (timeouts, network errors). */
  noAnswerFailed?: number;
}

export function emptyBillStats(): BillStats {
  return { listed: 0, skipped: 0, unchanged: 0, fetched: 0, written: 0, stale: 0, requests: 0, failed: [], duplicateActions: 0, shortActions: [], incompleteEntries: 0, unmappedBills: 0, unmappedActions: 0 };
}

export function briefBillStats(s: BillStats): Record<string, unknown> {
  return {
    listed: s.listed,
    skipped: s.skipped,
    unchanged: s.unchanged,
    fetched: s.fetched,
    written: s.written,
    stale: s.stale,
    requests: s.requests,
    requestsPerBill: s.fetched + s.unchanged > 0 ? Math.round((s.requests / (s.fetched + s.unchanged)) * 100) / 100 : null,
    failed: s.failed.length,
    failedIds: s.failed.slice(0, 20),
    duplicateActions: s.duplicateActions,
    shortActions: s.shortActions.slice(0, 20),
    incompleteEntries: s.incompleteEntries,
    unmappedBills: s.unmappedBills,
    unmappedActions: s.unmappedActions,
  };
}

/**
 * Whether a listed bill must be read again.
 *  - never read: yes;
 *  - read since `since` (the start of this backfill pass, or the end of the incremental's window,
 *    before which every update the listing shows happened): no;
 *  - the listing's updateDateIncludingText is a timestamp (the documentation's example; real
 *    listings give a bare date, so this is for if that changes): only if
 *    our last read started before it, give or take CLOCK_MARGIN_MS. A text-only change also counts
 *    (one extra read; text isn't stored);
 *  - else the listing's updateDate is a timestamp: only if it's newer than the stored updateDate;
 *  - else it's a bare date (what real listings give): only if the stored copy was read before
 *    that day was over. Such a bill may turn out unchanged; then only its item is read (fetchBill).
 */
export function needsFetch(listed: Pick<ListedBill, "updateDate" | "updateDateIncludingText">, stored: StoredFetchState | undefined, since: Date | null): boolean {
  if (!stored?.fetchedAt) return true;
  const fetchedAt = stored.fetchedAt.getTime();
  if (since && fetchedAt >= since.getTime()) return false;
  const withText = listed.updateDateIncludingText;
  if (withText && hasTime(withText)) {
    const t = instantOf(withText);
    if (t) return fetchedAt < t.getTime() + CLOCK_MARGIN_MS;
  }
  const updated = instantOf(listed.updateDate);
  if (!updated) return true;
  if (hasTime(listed.updateDate)) return !stored.apiUpdateDate || updated.getTime() > stored.apiUpdateDate.getTime();
  return fetchedAt < updated.getTime() + DATE_ONLY_MARGIN_MS;
}

async function readAll<T>(
  api: BillApi,
  path: string,
  parse: (json: unknown) => { items: T[]; count: number },
  counter: { requests: number },
): Promise<{ items: T[]; count: number }> {
  const items: T[] = [];
  let count = 0;
  for (let offset = 0; ; offset += MAX_PAGE_SIZE) {
    counter.requests += 1;
    const page = parse(await api.get(path, { limit: MAX_PAGE_SIZE, offset }));
    items.push(...page.items);
    count = page.count;
    if (page.items.length === 0 || offset + MAX_PAGE_SIZE >= count) break;
  }
  return { items, count };
}

export interface FetchBillResult extends FetchedBill {
  requests: number;
  duplicateActions: number;
  /** The actions list held fewer than the item's count. */
  shortActions: boolean;
  /** Actions without text and committee activities without a date, left out (see parse.ts). */
  incompleteEntries: number;
}

export interface UnchangedBill {
  unchanged: true;
  bill: ParsedBill;
  requests: number;
}

/**
 * Reads one bill: the item, then each list the item says isn't empty. With `storedUpdateDate`
 * (the stored item's updateDate, ISO), an item that still has it is returned as unchanged
 * without reading its lists.
 */
export async function fetchBill(
  api: BillApi,
  ref: { congress: number; billType: string; number: number },
  storedUpdateDate: string | null = null,
): Promise<FetchBillResult | UnchangedBill> {
  const base = `/bill/${ref.congress}/${ref.billType}/${ref.number}`;
  const counter = { requests: 1 };
  let withoutText = 0;
  let withoutDate = 0;
  const bill = parseBillItem(await api.get(base));
  if (bill.congress !== ref.congress || bill.billType !== ref.billType || bill.number !== ref.number) {
    throw new Error(`Congress.gov answered ${base} with ${bill.id}`);
  }
  if (storedUpdateDate !== null && bill.apiUpdateDate === storedUpdateDate) return { unchanged: true, bill, requests: 1 };
  // Every bill has at least one action; an item that reports none is read anyway.
  const actions = await readAll<ParsedAction>(api, `${base}/actions`, (j) => {
    const p = parseActionsPage(j);
    withoutText += p.withoutText;
    return { items: p.actions, count: p.count };
  }, counter);
  const ordered = orderActions(actions.items);
  let cosponsors: ParsedCosponsor[] = [];
  if (bill.counts.cosponsorsIncludingWithdrawn > 0) {
    const read = await readAll<ParsedCosponsor>(api, `${base}/cosponsors`, (j) => {
      const p = parseCosponsorsPage(j);
      return { items: p.cosponsors, count: p.count };
    }, counter);
    cosponsors = dedupeCosponsors(read.items);
  }
  let committees: BillCommitteeRow[] = [];
  if (bill.counts.committees > 0) {
    const read = await readAll<BillCommitteeRow>(api, `${base}/committees`, (j) => {
      const p = parseCommitteesPage(j);
      withoutDate += p.withoutDate;
      return { items: p.committees, count: p.count };
    }, counter);
    committees = read.items;
  }
  return {
    bill,
    actions: ordered.rows,
    cosponsors,
    committees,
    requests: counter.requests,
    duplicateActions: ordered.duplicates,
    shortActions: actions.items.length + withoutText < bill.counts.actions,
    incompleteEntries: withoutText + withoutDate,
  };
}

const tagCounts = new WeakMap<JobContext, number>();

/** Cache tags for a changed bill: "bills", and bill:{id} for the first MAX_BILL_TAGS of a run. */
export function addBillTags(ctx: JobContext, ...ids: (string | null | undefined)[]): void {
  ctx.changedTags.add("bills");
  for (const id of ids) {
    if (!id) continue;
    const n = tagCounts.get(ctx) ?? 0;
    if (n >= MAX_BILL_TAGS || ctx.changedTags.has(`bill:${id}`)) continue;
    ctx.changedTags.add(`bill:${id}`);
    tagCounts.set(ctx, n + 1);
  }
}

/** Runs fn over items, `limit` at a time. The first error stops new work; it's thrown once the rest finish. */
export async function eachLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++]!;
      try {
        await fn(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { error: unknown }).error;
}

export interface ProcessOptions {
  /** See needsFetch. */
  since: Date | null;
  /** Leave out bills of earlier Congresses than this (a guard; the listings asked for are per Congress). */
  minCongress?: number;
  /** Read whatever the listing says, lists included (retries of earlier failures). */
  force?: boolean;
  /** Epoch ms (on ctx.now()) after which no further bill is started: a RunStoppedError("time_limit"). */
  deadline?: number;
  /** Told how each bill read went: true once it's stored (or found unchanged), false when it failed. */
  onResult?: (id: string, ok: boolean) => void;
}

/** Throws the clean "time's up" stop when `deadline` (epoch ms, on ctx.now()) has passed. */
export function checkDeadline(ctx: JobContext, deadline: number | undefined, what: string): void {
  if (deadline !== undefined && ctx.now().getTime() >= deadline) {
    throw new RunStoppedError("time_limit", `${what} reached its time limit; the next run picks up where it stopped`);
  }
}

/**
 * Reads and stores the listed bills that changed. A failure on one bill (an HTTP error after the
 * retries, a response that doesn't parse, a row the database refuses) is recorded in stats.failed
 * and the others go on; a clean stop (budget, quota, time) stops the batch and is thrown.
 */
export async function processBills(ctx: JobContext, api: BillApi, listed: readonly ListedBill[], stats: BillStats, options: ProcessOptions): Promise<Map<string, string>> {
  const wanted = listed.filter((b) => b.congress >= (options.minCongress ?? 0));
  stats.listed += wanted.length;
  const states = await fetchStates(ctx.sql, wanted.map((b) => b.id));
  const todo = options.force ? wanted : wanted.filter((b) => needsFetch(b, states.get(b.id), options.since));
  stats.skipped += wanted.length - todo.length;
  /** Each processed bill's updateDate as Congress.gov's item gives it (a timestamp): read now, or stored. */
  const updated = new Map<string, string>();
  for (const b of wanted) {
    const at = states.get(b.id)?.apiUpdateDate;
    if (at) updated.set(b.id, at.toISOString());
  }

  await eachLimit(todo, BILL_WORKERS, async (ref) => {
    checkDeadline(ctx, options.deadline, "the bill step");
    const fetchedAt = ctx.now();
    try {
      const stored = options.force ? null : (states.get(ref.id)?.apiUpdateDate?.toISOString() ?? null);
      const result = await fetchBill(api, ref, stored);
      if ("unchanged" in result) {
        stats.unchanged += 1;
        stats.requests += result.requests;
        await touchBill(ctx.sql, ref.id, result.bill.apiUpdateDate, fetchedAt);
        updated.set(ref.id, result.bill.apiUpdateDate);
        options.onResult?.(ref.id, true);
        return;
      }
      stats.fetched += 1;
      stats.requests += result.requests;
      stats.duplicateActions += result.duplicateActions;
      if (result.shortActions) stats.shortActions.push(ref.id);
      if (result.incompleteEntries > 0) {
        stats.incompleteEntries += result.incompleteEntries;
        log("warn", "bill read with entries left out (an action without text or a committee activity without a date)", { bill: ref.id, left: result.incompleteEntries });
      }
      let unmapped = 0;
      const outcome = await storeBill(ctx.sql, result, fetchedAt, { onStatus: (status) => void (unmapped = status.unmapped.length) });
      updated.set(ref.id, result.bill.apiUpdateDate);
      if (outcome === "stale") stats.stale += 1;
      else {
        stats.written += 1;
        if (unmapped > 0) {
          stats.unmappedBills += 1;
          stats.unmappedActions += unmapped;
        }
        addBillTags(ctx, ref.id);
      }
      options.onResult?.(ref.id, true);
    } catch (error) {
      if (error instanceof RunStoppedError) throw error;
      stats.failed.push(ref.id);
      options.onResult?.(ref.id, false);
      log("warn", "bill failed; going on with the others", { bill: ref.id, error: error instanceof Error ? error.message : String(error) });
      if (isNoAnswerError(error)) stats.noAnswerFailed = (stats.noAnswerFailed ?? 0) + 1;
      if (stats.failed.length >= MAX_FAILURES_PER_RUN) {
        const noAnswer = (stats.noAnswerFailed ?? 0) >= stats.failed.length;
        throw new TooManyBillFailuresError(`${stats.failed.length} bills failed in this run (latest ${ref.id}); stopping. See the warnings above.`, noAnswer);
      }
    }
  });
  return updated;
}

/** A listed-bill reference from a stored ID ("119-hr-1"), for a forced read; null if malformed. */
export function refFromId(id: string): ListedBill | null {
  const m = /^(\d+)-([a-z]+)-(\d+)$/.exec(id);
  if (!m || !(BILL_TYPES as readonly string[]).includes(m[2]!)) return null;
  // updateDate is unused: a forced read ignores it.
  return { id, congress: Number(m[1]), billType: m[2] as BillType, number: Number(m[3]), updateDate: "", updateDateIncludingText: null };
}

/** One page of a bill listing. */
export async function listPage(api: BillApi, path: string, query: Record<string, string | number>): Promise<Json> {
  return api.get(path, { ...query, limit: MAX_PAGE_SIZE });
}

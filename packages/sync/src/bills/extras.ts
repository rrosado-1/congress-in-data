/**
 * Bill summaries and topic tags (CRS legislative subjects), in the 30-minute sync after the bills.
 * Migration 20261219060000_bill_summaries_subjects.sql has the tables and what each column holds.
 *
 * Summaries: /summaries/{congress}?fromDateTime&toDateTime, every page, for each Congress from the
 * 119th to the current one. Each listed summary carries its full text, so this costs one request
 * per 250 summaries: the first run loads the 119th's 6,688 (Dec 9, 2026) in about 27 requests, and
 * later runs one request each. Only the newest version of each bill's summary is kept (latest
 * action date, then latest update). The window starts SUMMARY_OVERLAP_MS before the newest
 * summary update stored, so a summary the listing skips while it moves (an entry that changes
 * again during the read shifts the later ones up a place) is read on one of the next runs; storing
 * the same version again changes nothing. A summary of a bill that isn't stored yet is stored
 * anyway; the bill page finds it once the bill arrives.
 *
 * Subjects: CRS adds subjects to a bill days to months after it's introduced, and that doesn't
 * move the bill's updateDate (seen on Dec 9, 2026: HR 65 listed as updated Feb 12, its subjects
 * dated Feb 14), so the bill listing can't say when to read them. Each run reads the subjects of
 * up to SUBJECTS_PER_RUN bills (fewer when the run's request budget is low): bills never read
 * first, then bills Congress.gov changed since their last read, then, at most
 * MAX_RECHECKS_PER_RUN a run, bills of the current Congress last read over SUBJECT_RECHECK_MS ago,
 * oldest first (spread out this way, rechecks don't all come due on the same day). A closed
 * Congress's bills are read again only when they change. One request a bill (one more per 250
 * subjects). The first load of the 119th's 20,386 bills takes about 70 runs (a day and a half);
 * after that a run reads the bills that changed plus up to 60 rechecks.
 *
 * A bill whose subjects fail is stamped (subjects_failed_at) and left for SUBJECT_RETRY_MS, so a
 * bill that keeps failing can't hold up the others; a 404 means Congress.gov has no subjects for
 * it, stored as none. After MAX_SUBJECT_FAILURES failures in one run the step stops and the run
 * ends partial (fetchFailures); the votes and bills stored before it stay.
 *
 * A bill whose subjects or summary changed gets its cache tags (addBillTags), so its page and the
 * bills list refresh.
 */
import { RunStoppedError } from "../budget.js";
import { log } from "../log.js";
import { congressStartYear } from "../normalize.js";
import type { JobContext } from "../jobs/context.js";
import { CongressGovHttpError, type BillApi } from "./api.js";
import { addBillTags, checkDeadline, eachLimit } from "./ingest.js";
import { BILL_TYPES, dayOf, instantOf, type Json } from "./parse.js";
import { pgTextArray } from "./store.js";

/** Summaries listed a page. */
export const SUMMARY_PAGE_SIZE = 250;
/** The summaries window starts this long before the newest stored update. */
export const SUMMARY_OVERLAP_MS = 24 * 3600_000;
/** Pages of one Congress's summaries read at most in a run (about 30 load the 119th whole). */
export const MAX_SUMMARY_PAGES = 60;
/** Bills whose subjects a run reads at most. Two runs an hour at 300 plus the bills leave room under the incremental job's hourly share. */
export const SUBJECTS_PER_RUN = 300;
/** Of those, bills read again only because their last read is old. */
export const MAX_RECHECKS_PER_RUN = 60;
/** Requests left in the run's budget for whatever follows the subjects. */
export const SUBJECTS_BUDGET_RESERVE = 50;
/** A current-Congress bill's subjects are read again this long after the last read. */
export const SUBJECT_RECHECK_MS = 14 * 24 * 3600_000;
/** A bill whose subjects failed is tried again after this long. */
export const SUBJECT_RETRY_MS = 6 * 3600_000;
/** A run's subject step stops after this many failed bills. */
export const MAX_SUBJECT_FAILURES = 20;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : typeof v === "number" ? String(v) : null);

// ---------------------------------------------------------------------------
// Summary text: Congress.gov's HTML to the stored plain text.
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  mdash: "—",
  ndash: "–",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  sect: "§",
  para: "¶",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  bull: "•",
  middot: "·",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  shy: "",
  zwnj: "",
  zwj: "",
  laquo: "«",
  raquo: "»",
  times: "×",
  minus: "−",
  plusmn: "±",
  cent: "¢",
  pound: "£",
  euro: "€",
  yen: "¥",
  frac13: "⅓",
  dagger: "†",
  Dagger: "‡",
  prime: "′",
  Prime: "″",
  sbquo: "‚",
  bdquo: "„",
  aacute: "á",
  Aacute: "Á",
  eacute: "é",
  Eacute: "É",
  iacute: "í",
  Iacute: "Í",
  oacute: "ó",
  Oacute: "Ó",
  uacute: "ú",
  Uacute: "Ú",
  agrave: "à",
  egrave: "è",
  ntilde: "ñ",
  Ntilde: "Ñ",
  uuml: "ü",
  Uuml: "Ü",
  ouml: "ö",
  Ouml: "Ö",
  auml: "ä",
  Auml: "Ä",
  ccedil: "ç",
  Ccedil: "Ç",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return " ";
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

const BLOCK_TAGS = new Set(["p", "div", "li", "ul", "ol", "br", "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "td", "th", "blockquote", "pre", "hr", "dl", "dt", "dd"]);
const BOLD_TAGS = new Set(["strong", "b"]);
/** Tags whose content isn't text. */
const SKIP_TAGS = new Set(["script", "style"]);

/** Markers the site reads at the start of a stored block. */
export const LIST_MARK = "• ";
export const HEADING_MARK = "# ";

/**
 * Congress.gov's summary HTML (seen Dec 9, 2026: p, strong, b, em, i, a, ul, ol, li, br, sup, sub,
 * div, tt, and &nbsp; / &amp;) as plain text: blocks separated by a blank line; a list item starts
 * LIST_MARK (an ordered list's item then its number, "• 2. "), a paragraph that's bold throughout
 * starts HEADING_MARK. Links keep their words, not their addresses; every other tag is dropped. A
 * paragraph whose own text starts with a marker gets a no-break space in it, so it isn't read as
 * one. Loose HTML is read forgivingly: an <li> left open ends at the next one or at its list's end,
 * bold left open ends with its block, and a "<" not followed by a letter, "/" or "!" is text.
 */
export function summaryText(html: string): string {
  // fresh: an item just opened, holding nothing but its number, which a <p> inside it goes on.
  // number: an ordered item's own number, added as its first part.
  const blocks: { kind: "p" | "li"; parts: { text: string; bold: boolean }[]; fresh?: boolean; number?: number }[] = [];
  let current: (typeof blocks)[number] | null = null;
  let bold = 0;
  // Open lists, innermost last; inItem: inside one of its items.
  const lists: { ordered: boolean; n: number; inItem: boolean }[] = [];
  const inItem = () => lists.length > 0 && lists[lists.length - 1]!.inItem;
  let skipping: string | null = null;
  const flush = () => {
    if (current) blocks.push(current);
    current = null;
  };
  for (const token of html.split(/(<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>)/)) {
    if (token === "" || token.startsWith("<!--")) continue;
    const tag = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)[^>]*?(\/?)\s*>$/.exec(token);
    if (tag) {
      const closing = tag[1] === "/";
      const name = tag[2]!.toLowerCase();
      const selfClosing = tag[3] === "/";
      if (skipping) {
        if (closing && name === skipping) skipping = null;
        continue;
      }
      if (SKIP_TAGS.has(name) && !closing && !selfClosing) {
        skipping = name;
        continue;
      }
      if (BOLD_TAGS.has(name)) {
        if (!selfClosing) bold = Math.max(0, bold + (closing ? -1 : 1));
        continue;
      }
      if (!BLOCK_TAGS.has(name)) continue;
      if (current?.fresh && !closing && name !== "li" && name !== "ul" && name !== "ol") continue;
      // A block's end, closed or ended by the next one opening, ends bold left open in it; a
      // <br> or <hr> doesn't (<b>Title<br>Sub</b> stays bold).
      // Only a block with real text in it: white space between tags (pretty-printed HTML) opens none.
      const open = current !== null && current.parts.some((p) => p.text.trim() !== "");
      flush();
      if (closing || (open && name !== "br" && name !== "hr")) bold = 0;
      if (name === "ul" || name === "ol") {
        if (closing) lists.pop();
        else if (!selfClosing) lists.push({ ordered: name === "ol", n: 0, inItem: false });
        continue;
      }
      if (name === "li") {
        if (lists.length === 0) lists.push({ ordered: false, n: 0, inItem: false }); // an item outside any list
        const list = lists[lists.length - 1]!;
        if (closing || selfClosing) {
          list.inItem = false;
          continue;
        }
        list.inItem = true;
        list.n += 1;
        current = list.ordered
          ? { kind: "li", parts: [{ text: `${list.n}. `, bold: false }], fresh: true, number: list.n }
          : { kind: "li", parts: [], fresh: true };
        continue;
      }
      if (!closing && !selfClosing && name !== "br" && name !== "hr") {
        current = { kind: inItem() ? "li" : "p", parts: [] };
      }
      continue;
    }
    if (skipping) continue;
    current ??= { kind: inItem() ? "li" : "p", parts: [] };
    if (token.trim()) current.fresh = false;
    current.parts.push({ text: decodeEntities(token), bold: bold > 0 });
  }
  flush();
  const out: string[] = [];
  for (const block of blocks) {
    // Control characters out (tabs and newlines become spaces), then runs of white space to one.
    const text = block.parts
      .map((p) => p.text)
      .join("")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    if (block.number !== undefined && text === `${block.number}.`) continue; // a numbered item with nothing in it
    if (block.kind === "li") {
      out.push(LIST_MARK + text);
      continue;
    }
    const allBold = block.parts.every((p) => p.bold || p.text.trim() === "");
    if (allBold) {
      out.push(HEADING_MARK + text);
      continue;
    }
    // Keep a paragraph that happens to start like a marker from being read as one.
    out.push(text.startsWith(LIST_MARK) || text.startsWith(HEADING_MARK) ? `${text[0]} ${text.slice(2)}` : text);
  }
  return out.join("\n\n");
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

export interface ParsedSummary {
  billId: string;
  congress: number;
  versionCode: string;
  actionDate: string;
  actionDesc: string | null;
  text: string;
  /** ISO timestamp. */
  apiUpdateDate: string;
}

/** One page of /summaries/{congress}: the summaries it lists, and the ones left out (a required field missing). */
export function parseSummariesPage(json: unknown, congress: number): { summaries: ParsedSummary[]; count: number; skipped: number } {
  const page = isObject(json) ? json : {};
  const items = Array.isArray(page.summaries) ? page.summaries.filter(isObject) : [];
  const pagination = isObject(page.pagination) ? page.pagination : {};
  const count = typeof pagination.count === "number" ? pagination.count : items.length;
  const summaries: ParsedSummary[] = [];
  let skipped = 0;
  for (const item of items) {
    const bill = isObject(item.bill) ? item.bill : {};
    const type = str(bill.type)?.toLowerCase().replace(/[^a-z]/g, "") ?? "";
    const number = str(bill.number);
    const billCongress = typeof bill.congress === "number" ? bill.congress : Number(str(bill.congress));
    const actionDate = dayOf(item.actionDate);
    const updated = instantOf(item.updateDate);
    const html = typeof item.text === "string" ? item.text : null;
    const text = html === null ? "" : summaryText(html);
    if (!(BILL_TYPES as readonly string[]).includes(type) || !number || !/^\d+$/.test(number) || billCongress !== congress || !actionDate || !updated || !text) {
      skipped += 1;
      continue;
    }
    summaries.push({
      billId: `${congress}-${type}-${Number(number)}`,
      congress,
      versionCode: str(item.versionCode) ?? "",
      actionDate,
      actionDesc: str(item.actionDesc),
      text,
      apiUpdateDate: updated.toISOString(),
    });
  }
  return { summaries, count, skipped };
}

/** True when summary a is newer than b: a later action date, or the same and a later update. */
export function newerSummary(a: Pick<ParsedSummary, "actionDate" | "apiUpdateDate">, b: Pick<ParsedSummary, "actionDate" | "apiUpdateDate">): boolean {
  if (a.actionDate !== b.actionDate) return a.actionDate > b.actionDate;
  return Date.parse(a.apiUpdateDate) > Date.parse(b.apiUpdateDate);
}

/** The newest summary of each bill in a list. */
export function latestSummaries(list: readonly ParsedSummary[]): ParsedSummary[] {
  const byBill = new Map<string, ParsedSummary>();
  for (const s of list) {
    const cur = byBill.get(s.billId);
    if (!cur || newerSummary(s, cur)) byBill.set(s.billId, s);
  }
  return [...byBill.values()].sort((a, b) => (a.billId < b.billId ? -1 : a.billId > b.billId ? 1 : 0));
}

/** Rows per multi-row insert. */
const CHUNK = 200;

/**
 * Stores summaries, each only when it's newer than the bill's stored one (see newerSummary), and
 * returns the IDs of the bills whose summary was written.
 */
export async function storeSummaries(sql: JobContext["sql"], list: readonly ParsedSummary[], fetchedAt: Date): Promise<string[]> {
  const latest = latestSummaries(list);
  const written: string[] = [];
  for (let i = 0; i < latest.length; i += CHUNK) {
    const rows = latest.slice(i, i + CHUNK).map((s) => ({
      bill_id: s.billId,
      congress: s.congress,
      version_code: s.versionCode,
      action_date: s.actionDate,
      action_desc: s.actionDesc,
      text: s.text,
      api_update_date: s.apiUpdateDate,
      fetched_at: fetchedAt,
    }));
    const done = await sql<{ bill_id: string }[]>`
      insert into bill_summaries ${sql(rows, "bill_id", "congress", "version_code", "action_date", "action_desc", "text", "api_update_date", "fetched_at")}
      on conflict (bill_id) do update set
        congress = excluded.congress, version_code = excluded.version_code, action_date = excluded.action_date,
        action_desc = excluded.action_desc, text = excluded.text, api_update_date = excluded.api_update_date,
        fetched_at = excluded.fetched_at
      where (excluded.action_date, excluded.api_update_date) > (bill_summaries.action_date, bill_summaries.api_update_date)
      returning bill_id`;
    for (const r of done) written.push(r.bill_id);
  }
  return written;
}

export interface SummaryStats {
  requests: number;
  listed: number;
  skipped: number;
  written: number;
  /** Listings read again from the start because their count changed while being read. */
  reread: number;
  /** Listings cut short at MAX_SUMMARY_PAGES that weren't oldest first, so nothing was stored. */
  unordered?: number;
}

/** January 1 of a Congress's first year: where its summaries are read from while none is stored. */
const congressStart = (congress: number) => new Date(Date.UTC(congressStartYear(congress), 0, 1));

/** Where a Congress's summaries window starts: SUMMARY_OVERLAP_MS before the newest stored update, or the Congress's first year. */
export async function summaryWindowStart(sql: JobContext["sql"], congress: number): Promise<Date> {
  const [row] = await sql<{ newest: Date | null }[]>`select max(api_update_date) as newest from bill_summaries where congress = ${congress}`;
  if (row?.newest) return new Date(row.newest.getTime() - SUMMARY_OVERLAP_MS);
  return congressStart(congress);
}

/** The API's date-time filter format: YYYY-MM-DDTHH:MM:SSZ. */
export function apiDateTime(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Reads and stores each Congress's summaries updated since its window start. A listing whose count
 * changes while it's read (an entry moved) is read once more from the start.
 */
export async function syncSummaries(ctx: JobContext, api: BillApi, congresses: readonly number[], options: { deadline?: number } = {}): Promise<SummaryStats> {
  const stats: SummaryStats = { requests: 0, listed: 0, skipped: 0, written: 0, reread: 0 };
  for (const congress of congresses) {
    const from = await summaryWindowStart(ctx.sql, congress);
    const to = ctx.now();
    // Oldest update first: a read cut short at MAX_SUMMARY_PAGES stores the oldest, and the next run's
    // window starts from the newest of those, so nothing is passed over.
    const query = { fromDateTime: apiDateTime(from), toDateTime: apiDateTime(to), sort: "updateDate+asc", limit: SUMMARY_PAGE_SIZE };
    let collected: ParsedSummary[] = [];
    let complete = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      collected = [];
      complete = false;
      let firstCount: number | null = null;
      let moved = false;
      for (let page = 0, offset = 0; page < MAX_SUMMARY_PAGES; page++, offset += SUMMARY_PAGE_SIZE) {
        checkDeadline(ctx, options.deadline, "the summary step");
        stats.requests += 1;
        let json: Json;
        try {
          json = await api.get(`/summaries/${congress}`, { ...query, offset });
        } catch (error) {
          // A later Congress with no summary stored may not be listed yet: no summaries, not a failed run.
          const notListed = page === 0 && congress !== congresses[0] && from.getTime() === congressStart(congress).getTime();
          if (!(notListed && error instanceof CongressGovHttpError && error.status === 404)) throw error;
          log("info", "Congress.gov doesn't list this Congress's summaries yet", { congress });
          complete = true;
          break;
        }
        const parsed = parseSummariesPage(json, congress);
        stats.skipped += parsed.skipped;
        collected.push(...parsed.summaries);
        firstCount ??= parsed.count;
        if (parsed.count !== firstCount) moved = true;
        if (parsed.summaries.length + parsed.skipped === 0 || offset + SUMMARY_PAGE_SIZE >= parsed.count) {
          complete = true;
          break;
        }
      }
      if (!moved) break;
      stats.reread += 1;
    }
    stats.listed += collected.length;
    // A read cut short is stored only if it really came oldest first; otherwise the window would
    // move past summaries never read, so nothing is stored and the next run reads it again.
    if (!complete && !collected.every((s, i) => i === 0 || collected[i - 1]!.apiUpdateDate <= s.apiUpdateDate)) {
      log("error", "summaries listing cut short and not in update order; storing none of it", { congress, listed: collected.length });
      stats.unordered = (stats.unordered ?? 0) + 1;
      ctx.fetchFailures.push(`summaries of Congress ${congress} (listing not oldest first)`);
      continue;
    }
    const written = await storeSummaries(ctx.sql, collected, ctx.now());
    stats.written += written.length;
    addBillTags(ctx, ...written);
  }
  return stats;
}

// ---------------------------------------------------------------------------
// Subjects
// ---------------------------------------------------------------------------

/** One page of /bill/{congress}/{type}/{number}/subjects: the legislative subjects' names. */
export function parseSubjectsPage(json: unknown): { names: string[]; count: number } {
  const page = isObject(json) ? json : {};
  const subjects = isObject(page.subjects) ? page.subjects : {};
  const list = Array.isArray(subjects.legislativeSubjects) ? subjects.legislativeSubjects.filter(isObject) : [];
  const names = list.map((s) => str(s.name)?.replace(/\s+/g, " ")).filter((n): n is string => !!n);
  const pagination = isObject(page.pagination) ? page.pagination : {};
  const count = typeof pagination.count === "number" ? pagination.count : list.length;
  return { names, count };
}

/** Subjects as stored: each once, sorted without regard to case. */
export function normalizeSubjects(names: readonly string[]): string[] {
  return [...new Set(names)].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Bills whose subjects are due, in the order they're read: never read, then changed on
 * Congress.gov since their last read (bills.api_update_date), then up to MAX_RECHECKS_PER_RUN bills
 * of `recheckFrom` and later Congresses last read over SUBJECT_RECHECK_MS ago. A bill whose read
 * failed less than SUBJECT_RETRY_MS ago waits.
 */
export async function dueSubjectBills(sql: JobContext["sql"], now: Date, limit: number, minCongress: number, recheckFrom = minCongress): Promise<string[]> {
  if (limit <= 0) return [];
  const retryAfter = new Date(now.getTime() - SUBJECT_RETRY_MS);
  const recheckBefore = new Date(now.getTime() - SUBJECT_RECHECK_MS);
  const first = await sql<{ id: string }[]>`
    select id from bills
    where congress >= ${minCongress}
      and (subjects_failed_at is null or subjects_failed_at < ${retryAfter})
      and (subjects_checked_at is null or subjects_checked_at < api_update_date)
    order by (subjects_checked_at is null) desc, subjects_failed_at asc nulls first, id
    limit ${limit}`;
  const ids = first.map((r) => r.id);
  const room = Math.min(limit - ids.length, MAX_RECHECKS_PER_RUN);
  if (room <= 0) return ids;
  const again = await sql<{ id: string }[]>`
    select id from bills
    where congress >= ${recheckFrom}
      and (subjects_failed_at is null or subjects_failed_at < ${retryAfter})
      and subjects_checked_at < ${recheckBefore}
      and (api_update_date is null or subjects_checked_at >= api_update_date)
    order by subjects_checked_at, id
    limit ${room}`;
  return [...ids, ...again.map((r) => r.id)];
}

/** Writes a bill's subjects and when they were read; true when the subjects changed. */
export async function storeSubjects(sql: JobContext["sql"], id: string, subjects: readonly string[], checkedAt: Date): Promise<boolean> {
  const rows = await sql<{ changed: boolean }[]>`
    with old as (select subjects from bills where id = ${id})
    update bills set subjects = ${pgTextArray(subjects)}::text[], subjects_checked_at = ${checkedAt}, subjects_failed_at = null
    where id = ${id}
    returning (select old.subjects from old) is distinct from ${pgTextArray(subjects)}::text[] as changed`;
  return rows[0]?.changed ?? false;
}

/** Marks a failed read, so the bill waits SUBJECT_RETRY_MS (see dueSubjectBills). */
export async function markSubjectsFailed(sql: JobContext["sql"], id: string, at: Date): Promise<void> {
  await sql`update bills set subjects_failed_at = ${at} where id = ${id}`;
}

export interface SubjectStats {
  due: number;
  read: number;
  changed: number;
  requests: number;
  failed: string[];
  /** Why the step ended early: too many failures, or a clean stop (time, budget), which the caller rethrows. */
  stopped?: "failures" | RunStoppedError;
}

/** Reads one bill's subjects, every page. */
export async function fetchSubjects(api: BillApi, id: string, counter: { requests: number }): Promise<string[]> {
  const m = /^(\d+)-([a-z]+)-(\d+)$/.exec(id);
  if (!m) throw new Error(`not a bill ID: ${id}`);
  const names: string[] = [];
  for (let offset = 0; ; offset += SUMMARY_PAGE_SIZE) {
    counter.requests += 1;
    const page = parseSubjectsPage(await api.get(`/bill/${m[1]}/${m[2]}/${m[3]}/subjects`, { limit: SUMMARY_PAGE_SIZE, offset }));
    names.push(...page.names);
    if (page.names.length === 0 || offset + SUMMARY_PAGE_SIZE >= page.count) break;
  }
  return normalizeSubjects(names);
}

/**
 * Reads the subjects of up to `limit` due bills (see dueSubjectBills). A bill that fails is
 * logged, stamped and goes on waiting; a 404 is stored as no subjects. After MAX_SUBJECT_FAILURES
 * failures the step stops and they're added to the run's fetchFailures (the run ends partial). A
 * clean stop (time, budget) ends the step too, returned in `stopped` with what was done so far.
 */
export async function refreshSubjects(
  ctx: JobContext,
  api: BillApi,
  options: { limit: number; minCongress: number; recheckFrom?: number; deadline?: number },
): Promise<SubjectStats> {
  const ids = await dueSubjectBills(ctx.sql, ctx.now(), options.limit, options.minCongress, options.recheckFrom);
  const stats: SubjectStats = { due: ids.length, read: 0, changed: 0, requests: 0, failed: [] };
  const store = async (id: string, subjects: string[], checkedAt: Date) => {
    stats.read += 1;
    if (await storeSubjects(ctx.sql, id, subjects, checkedAt)) {
      stats.changed += 1;
      addBillTags(ctx, id);
    }
  };
  try {
    await eachLimit(ids, 4, async (id) => {
      if (stats.stopped) return;
      checkDeadline(ctx, options.deadline, "the subject step");
      const checkedAt = ctx.now();
      try {
        await store(id, await fetchSubjects(api, id, stats), checkedAt);
      } catch (error) {
        if (error instanceof RunStoppedError) throw error;
        if (error instanceof CongressGovHttpError && error.status === 404) {
          await store(id, [], checkedAt);
          return;
        }
        stats.failed.push(id);
        await markSubjectsFailed(ctx.sql, id, checkedAt);
        log("warn", "bill subjects failed; going on with the others", { bill: id, error: error instanceof Error ? error.message : String(error) });
        if (stats.failed.length >= MAX_SUBJECT_FAILURES && !stats.stopped) {
          stats.stopped = "failures";
          log("error", "bill subjects: too many failures; stopping the subject step", { failed: stats.failed.length });
        }
      }
    });
  } catch (error) {
    if (!(error instanceof RunStoppedError)) throw error;
    stats.stopped = error;
  }
  if (stats.stopped === "failures") ctx.fetchFailures.push(...stats.failed.map((id) => `subjects of ${id}`));
  return stats;
}

/** How many bills' subjects a run reads: SUBJECTS_PER_RUN, less when the run's budget is low. */
export function subjectsLimit(remaining: number): number {
  return Math.max(0, Math.min(SUBJECTS_PER_RUN, remaining - SUBJECTS_BUDGET_RESERVE));
}

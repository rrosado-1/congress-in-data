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
 * first, then bills changed since their last read, then those last read over SUBJECT_RECHECK_MS
 * ago, oldest first. One request a bill (one more per 250 subjects). The first load of the 119th's
 * 20,386 bills takes about 50 runs (a day); after that a run reads about 60.
 *
 * A bill whose subjects or summary changed gets its cache tags (addBillTags), so its page and the
 * bills list refresh.
 */
import { RunStoppedError } from "../budget.js";
import { log } from "../log.js";
import { congressStartYear } from "../normalize.js";
import type { JobContext } from "../jobs/context.js";
import type { BillApi } from "./api.js";
import { addBillTags, checkDeadline, eachLimit } from "./ingest.js";
import { BILL_TYPES, dayOf, instantOf, type Json } from "./parse.js";
import { pgTextArray } from "./store.js";

/** Summaries listed a page. */
export const SUMMARY_PAGE_SIZE = 250;
/** The summaries window starts this long before the newest stored update. */
export const SUMMARY_OVERLAP_MS = 24 * 3600_000;
/** Pages of one Congress's summaries read at most in a run (about 30 load the 119th whole). */
export const MAX_SUMMARY_PAGES = 60;
/** Bills whose subjects a run reads at most. */
export const SUBJECTS_PER_RUN = 400;
/** Requests left in the run's budget for whatever follows the subjects. */
export const SUBJECTS_BUDGET_RESERVE = 50;
/** A bill's subjects are read again this long after the last read. */
export const SUBJECT_RECHECK_MS = 7 * 24 * 3600_000;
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
  eacute: "é",
  ntilde: "ñ",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return " ";
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? whole;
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
 * LIST_MARK, a paragraph that's bold throughout starts HEADING_MARK. Links keep their words, not
 * their addresses; every other tag is dropped. A paragraph whose own text starts with a marker gets
 * a no-break space in it, so it isn't read as one.
 */
export function summaryText(html: string): string {
  const blocks: { kind: "p" | "li"; parts: { text: string; bold: boolean }[] }[] = [];
  let current: (typeof blocks)[number] | null = null;
  let bold = 0;
  let listItems = 0;
  let skipping: string | null = null;
  const flush = () => {
    if (current) blocks.push(current);
    current = null;
  };
  for (const token of html.split(/(<[^>]*>)/)) {
    if (token === "") continue;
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
      flush();
      if (name === "li") listItems = Math.max(0, listItems + (closing ? -1 : selfClosing ? 0 : 1));
      if (!closing && !selfClosing && name !== "ul" && name !== "ol" && name !== "br" && name !== "hr") {
        current = { kind: listItems > 0 ? "li" : "p", parts: [] };
      }
      continue;
    }
    if (skipping || token.startsWith("<")) continue;
    current ??= { kind: listItems > 0 ? "li" : "p", parts: [] };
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
}

/** Where a Congress's summaries window starts: SUMMARY_OVERLAP_MS before the newest stored update, or the Congress's first year. */
export async function summaryWindowStart(sql: JobContext["sql"], congress: number): Promise<Date> {
  const [row] = await sql<{ newest: Date | null }[]>`select max(api_update_date) as newest from bill_summaries where congress = ${congress}`;
  if (row?.newest) return new Date(row.newest.getTime() - SUMMARY_OVERLAP_MS);
  return new Date(Date.UTC(congressStartYear(congress), 0, 1));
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
    const query = { fromDateTime: apiDateTime(from), toDateTime: apiDateTime(to), limit: SUMMARY_PAGE_SIZE };
    let collected: ParsedSummary[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      collected = [];
      let firstCount: number | null = null;
      let moved = false;
      for (let page = 0, offset = 0; page < MAX_SUMMARY_PAGES; page++, offset += SUMMARY_PAGE_SIZE) {
        checkDeadline(ctx, options.deadline, "the summary step");
        stats.requests += 1;
        const parsed = parseSummariesPage(await api.get(`/summaries/${congress}`, { ...query, offset }), congress);
        stats.skipped += parsed.skipped;
        collected.push(...parsed.summaries);
        firstCount ??= parsed.count;
        if (parsed.count !== firstCount) moved = true;
        if (parsed.summaries.length + parsed.skipped === 0 || offset + SUMMARY_PAGE_SIZE >= parsed.count) break;
      }
      if (!moved) break;
      stats.reread += 1;
    }
    stats.listed += collected.length;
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

/** Bills whose subjects are due, in the order they're read (see the file's comment). */
export async function dueSubjectBills(sql: JobContext["sql"], now: Date, limit: number, minCongress: number): Promise<string[]> {
  if (limit <= 0) return [];
  const before = new Date(now.getTime() - SUBJECT_RECHECK_MS);
  const rows = await sql<{ id: string }[]>`
    select id from bills
    where congress >= ${minCongress}
      and (subjects_checked_at is null or subjects_checked_at < fetched_at or subjects_checked_at < ${before})
    order by (subjects_checked_at is null) desc,
      (subjects_checked_at < fetched_at) desc nulls last,
      subjects_checked_at asc nulls first,
      id
    limit ${limit}`;
  return rows.map((r) => r.id);
}

/** Writes a bill's subjects and when they were read; true when the subjects changed. */
export async function storeSubjects(sql: JobContext["sql"], id: string, subjects: readonly string[], checkedAt: Date): Promise<boolean> {
  const rows = await sql<{ changed: boolean }[]>`
    with old as (select subjects from bills where id = ${id})
    update bills set subjects = ${pgTextArray(subjects)}::text[], subjects_checked_at = ${checkedAt}
    where id = ${id}
    returning (select old.subjects from old) is distinct from ${pgTextArray(subjects)}::text[] as changed`;
  return rows[0]?.changed ?? false;
}

export interface SubjectStats {
  due: number;
  read: number;
  changed: number;
  requests: number;
  failed: string[];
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
 * logged and left due; the step stops after MAX_SUBJECT_FAILURES of them. A clean stop (time,
 * budget) is thrown.
 */
export async function refreshSubjects(ctx: JobContext, api: BillApi, options: { limit: number; minCongress: number; deadline?: number }): Promise<SubjectStats> {
  const ids = await dueSubjectBills(ctx.sql, ctx.now(), options.limit, options.minCongress);
  const stats: SubjectStats = { due: ids.length, read: 0, changed: 0, requests: 0, failed: [] };
  await eachLimit(ids, 4, async (id) => {
    checkDeadline(ctx, options.deadline, "the subject step");
    const checkedAt = ctx.now();
    try {
      const subjects = await fetchSubjects(api, id, stats);
      stats.read += 1;
      if (await storeSubjects(ctx.sql, id, subjects, checkedAt)) {
        stats.changed += 1;
        addBillTags(ctx, id);
      }
    } catch (error) {
      if (error instanceof RunStoppedError) throw error;
      stats.failed.push(id);
      log("warn", "bill subjects failed; going on with the others", { bill: id, error: error instanceof Error ? error.message : String(error) });
      if (stats.failed.length >= MAX_SUBJECT_FAILURES) throw new Error(`${stats.failed.length} bills' subjects failed in this run (latest ${id}); stopping`);
    }
  });
  return stats;
}

/** How many bills' subjects a run reads: SUBJECTS_PER_RUN, less when the run's budget is low. */
export function subjectsLimit(remaining: number): number {
  return Math.max(0, Math.min(SUBJECTS_PER_RUN, remaining - SUBJECTS_BUDGET_RESERVE));
}

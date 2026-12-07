/**
 * Pure helpers for the home page's activity feed: which days a page shows, how rows group by day,
 * where each row links. No data access, so they're easy to test. The rows come from the
 * activity_feed view (supabase/migrations/20261208000000_activity_feed.sql), which builds headlines.
 */
import { billListState, billPath, billsHref } from "./bill-view";
import { billLabel, fullTextBeyond, voteTitle, type FullText } from "./format";
import { groupName, type PartyTally } from "./vote-math";

export type FeedKind = "vote" | "bill_stage" | "bills_introduced";
export type FeedChamber = "all" | "house" | "senate";

export interface FeedRow {
  id: string;
  kind: FeedKind;
  /** The Eastern day, YYYY-MM-DD. */
  occurred_on: string;
  /** A roll call's time; null for bill rows, which have a date only. */
  occurred_at: string | null;
  congress: number;
  /** Null for a bill step that isn't one chamber's (passed both, signed, vetoed): shown under both. */
  chamber: "house" | "senate" | null;
  vote_id: string | null;
  bill_id: string | null;
  stage: string | null;
  headline: string;
  title: string | null;
  /** The measure's name (short title) when the headline leads with it; the number then goes under it. */
  bill_name: string | null;
  question: string | null;
  result: string | null;
  roll_number: number | null;
  yea: number | null;
  nay: number | null;
  nomination: boolean;
  election: boolean;
  bill_count: number | null;
}

/** Characters of a title the activity_feed view keeps (left(title, 200)). */
export const FEED_TITLE_KEPT = 200;

/** Days on a page of the feed. */
export const FEED_DAYS = 7;

/** The first day the site holds anything for (the 119th Congress opened January 3, 2025). */
export const FIRST_DAY = "2025-01-03";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Today in Washington, YYYY-MM-DD. */
export function easternToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** A YYYY-MM-DD day moved by n days. */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A YYYY-MM-DD string that names a day on the calendar (not 2026-02-30 or 2026-13-01). */
function isRealDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  // An out-of-range month or day (2026-13-01, 2026-12-32) gives an invalid Date, and
  // toISOString would throw on it, so check before formatting.
  const d = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export interface FeedWindow {
  /** The newest day shown. */
  until: string;
  /** The oldest day shown: FEED_DAYS days in all. */
  from: string;
  chamber: FeedChamber;
  /** The page ending today. */
  latest: boolean;
  today: string;
}

/** The page's days and chamber from its query string (?until=2026-03-05&chamber=senate); anything unknown falls back to the latest week. */
export function feedWindow(params: Record<string, string | string[] | undefined>, now: Date = new Date()): FeedWindow {
  const today = easternToday(now);
  const raw = typeof params.until === "string" ? params.until : "";
  const until = isRealDay(raw) && raw < today && raw >= FIRST_DAY ? raw : today;
  const c = params.chamber;
  const chamber: FeedChamber = c === "house" || c === "senate" ? c : "all";
  return { until, from: addDays(until, -(FEED_DAYS - 1)), chamber, latest: until === today, today };
}

/** The home page's address for these days and chamber, leaving defaults out. */
export function feedHref(w: Pick<FeedWindow, "today">, change: { until?: string; chamber?: FeedChamber }): string {
  const q = new URLSearchParams();
  if (change.until && change.until < w.today) q.set("until", change.until);
  if (change.chamber && change.chamber !== "all") q.set("chamber", change.chamber);
  const s = q.toString();
  return s ? `/?${s}` : "/";
}

/** The newer page's last day, or null on the latest page. */
export function newerUntil(w: FeedWindow): string | null {
  if (w.latest) return null;
  const next = addDays(w.until, FEED_DAYS);
  return next >= w.today ? w.today : next;
}

const KIND_ORDER: Record<FeedKind, number> = { vote: 0, bill_stage: 1, bills_introduced: 2 };
const CHAMBER_ORDER = { house: 0, senate: 1 } as const;

/** Within a day: roll calls newest first, then bill steps, then the counts of new bills (House first). */
export function compareRows(a: FeedRow, b: FeedRow): number {
  return (
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    (b.occurred_at ?? "").localeCompare(a.occurred_at ?? "") ||
    (a.chamber ? CHAMBER_ORDER[a.chamber] : 2) - (b.chamber ? CHAMBER_ORDER[b.chamber] : 2) ||
    a.id.localeCompare(b.id)
  );
}

export interface FeedDay {
  day: string;
  rows: FeedRow[];
}

/** Rows grouped by day, newest day first. */
export function groupByDay(rows: readonly FeedRow[]): FeedDay[] {
  const days = new Map<string, FeedRow[]>();
  for (const r of rows) days.set(r.occurred_on, [...(days.get(r.occurred_on) ?? []), r]);
  return [...days]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([day, list]) => ({ day, rows: list.sort(compareRows) }));
}

/** "Thursday, March 5" (with the year when it isn't this one). */
export function dayHeading(day: string, today: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  const text = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(d);
  if (day === today) return `Today, ${text}`;
  if (day === addDays(today, -1)) return `Yesterday, ${text}`;
  return text;
}

/** "Mar 1 – 7, 2026", "Feb 27 – Mar 5, 2026", "Dec 29, 2025 – Jan 4, 2026". */
export function rangeText(from: string, until: string): string {
  const month = (day: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short" }).format(new Date(`${day}T12:00:00Z`));
  const [fy, , fd] = from.split("-").map(Number) as [number, number, number];
  const [uy, , ud] = until.split("-").map(Number) as [number, number, number];
  if (fy !== uy) return `${month(from)} ${fd}, ${fy} – ${month(until)} ${ud}, ${uy}`;
  if (from.slice(0, 7) === until.slice(0, 7)) return `${month(from)} ${fd} – ${ud}, ${uy}`;
  return `${month(from)} ${fd} – ${month(until)} ${ud}, ${uy}`;
}

/** The bills list for one chamber (and Congress, when it isn't the current one). */
export function billsListHref(chamber: "house" | "senate" | null, congress: number, currentCongress: number): string {
  return billsHref(billListState({}, congress), { chamber: chamber ?? "all" }, currentCongress);
}

/** Where a row links: the vote page, the bill page, or the bills list for a daily count. */
export function rowHref(row: FeedRow, currentCongress: number): string | null {
  if (row.kind === "vote") return row.vote_id ? `/votes/${row.vote_id}` : null;
  if (row.kind === "bill_stage") return row.bill_id ? billPath(row.bill_id) : null;
  return billsListHref(row.chamber, row.congress, currentCongress);
}

/**
 * "Democrats* 45–2 · Republicans 0–53": yea–nay per party group. A group that counts independents
 * who caucus with it is marked *, as on the vote pages.
 */
export function tallyLine(groups: readonly PartyTally[]): string {
  return groups.map((g) => `${groupName(g.caucus)}${g.independents > 0 && g.caucus !== "I" ? "*" : ""} ${g.yea}–${g.nay}`).join(" · ");
}

export interface FeedCounts {
  votes: number;
  billSteps: number;
  introduced: number;
}

/** What the page's days hold, for the summary panel. */
export function countRows(rows: readonly FeedRow[]): FeedCounts {
  const out: FeedCounts = { votes: 0, billSteps: 0, introduced: 0 };
  for (const r of rows) {
    if (r.kind === "vote") out.votes += 1;
    else if (r.kind === "bill_stage") out.billSteps += 1;
    else out.introduced += r.bill_count ?? 0;
  }
  return out;
}

/** "3:12 PM", Eastern. */
export function timeOfDay(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

/**
 * The line under a row's headline: the measure's number when the headline already names it
 * ("House passes Laken Riley Act" over "H.R. 30"), else the title the headline leaves out.
 */
export function subline(row: FeedRow): string {
  if (row.bill_name && row.bill_id) return billLabel(row.bill_id);
  if (row.kind === "vote") return cutTitle(voteTitle({ title: row.title, question: row.question, bill_id: row.bill_id, roll_number: row.roll_number ?? 0 }));
  return cutTitle(row.title);
}

/**
 * The full text behind a feed row's short title, for its "…": the roll call's whole title when the
 * line under the headline cut it, else the bill's title when the row names the bill only by number
 * ("Senate passes H.J.Res. 210"). Null when the headline and the line under it already say it all.
 * `voteTitle` and `billTitle` are the full titles (feedTitles); without them, the row's own.
 */
export function feedFullText(row: FeedRow, full: { voteTitle?: string | null; billTitle?: string | null }): FullText | null {
  if (row.kind === "bills_introduced") return null;
  const shown = [row.headline, subline(row)];
  // Without the full title, the feed's copy, marked as cut when the feed cut it.
  const kept = row.title && row.title.length >= FEED_TITLE_KEPT ? `${row.title.trimEnd()}…` : row.title;
  // Read as the line under the headline does: a Clerk title that's only a number ("H R 4776") is the number.
  const ownRaw = row.kind === "vote" ? (full.voteTitle ?? kept) : null;
  const own = ownRaw ? voteTitle({ title: ownRaw, question: row.question, bill_id: row.bill_id, roll_number: row.roll_number ?? 0 }) : null;
  const bill = row.bill_id && !row.bill_name ? (full.billTitle ?? (row.kind === "bill_stage" ? kept : null)) : null;
  return fullTextBeyond(shown, [
    own ? { text: own } : null,
    bill ? { text: bill, ...(row.kind === "vote" ? { label: billLabel(row.bill_id!) } : {}) } : null,
  ]);
}

/** A long title cut at a word, with an ellipsis. */
export function cutTitle(title: string | null | undefined, max = 160): string {
  const t = (title ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

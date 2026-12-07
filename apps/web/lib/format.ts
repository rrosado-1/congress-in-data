import { BILL_TYPES, congressGovBillUrl, parseBillId } from "./bill-view";

const TZ = "America/New_York";

/** "Jan 16" (Eastern). */
export function shortDate(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" }).format(new Date(iso));
}

/** "Jan 16, 2025" (Eastern). */
export function mediumDate(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" }).format(new Date(iso));
}

/** "Thursday, Jan 16, 2025, 11:00 AM ET". */
export function longDateTime(iso: string): string {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long", month: "short", day: "numeric", year: "numeric" }).format(d);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).format(d);
  return `${day}, ${time} ET`;
}

export { stampTime } from "./stamp-time";

export function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0]!);
}

export function chamberName(chamber: string): string {
  return chamber === "senate" ? "Senate" : "House";
}

/** "H.R. 30" from "119-hr-30". */
export function billLabel(billId: string): string {
  const b = parseBillId(billId);
  if (b) return `${BILL_TYPES[b.type].label} ${b.number}`;
  const [, type, number] = billId.split("-");
  return `${type?.toUpperCase()} ${number}`;
}

/** congress.gov page for a bill, e.g. https://www.congress.gov/bill/119th-congress/house-bill/30 */
export function billUrl(billId: string): string | null {
  const b = parseBillId(billId);
  return b ? congressGovBillUrl(b.congress, b.type, b.number) : null;
}

/** "Jan 29, 2025" for a calendar date ("2025-01-29"), which has no time zone to convert. */
export function dayDate(day: string, withYear = true): string {
  const d = new Date(`${day.slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) }).format(d);
}

/**
 * What to call a vote. The House Clerk leaves the title blank on some amendment and procedural
 * votes and the stored title is then the raw legislation number ("H R 4776"); show "H.R. 4776".
 */
export function voteTitle(v: { title: string | null; question: string | null; bill_id: string | null; roll_number: number }): string {
  const raw = v.title?.trim();
  if (raw && !/^[A-Z](?: [A-Z]+)* \d+$/.test(raw)) return raw;
  if (v.bill_id) return billLabel(v.bill_id);
  return raw || v.question || `Roll call ${v.roll_number}`;
}

/**
 * A measure's title when it reads as a name ("Laken Riley Act", "GENIUS Act"), without a trailing
 * full stop; null when it's a description ("To amend title 10…", "Providing for consideration…").
 * The same test as the feed's activity_feed_bill_name() in
 * supabase/migrations/20261214000000_feed_bill_names.sql; keep the two in step.
 */
export function measureName(title: string | null | undefined): string | null {
  const t = (title ?? "").trim();
  if (t === "" || t.length > 150 || t.includes(";")) return null;
  if (/^[hs][. ]*((r|res|j[. ]*res|con[. ]*res)[. ]*)?\d+\b/i.test(t)) return null;
  if (/^(to|a bill|an act|a (joint |concurrent )?resolution|motion|senate amendment|house amendment|conference report|in the matter|of inquiry|relative to)\b/i.test(t)) return null;
  if (/\b(Act|Law)((,| of) \d{4})?( [IVX]+)?\.?$/.test(t) || /\bAct for Fiscal Years? \d{4}\.?$/.test(t)) return t.replace(/\.$/, "");
  if (/\.$/.test(t)) return null;
  if (/^(to|a|an|the|on|of|relative|resolution|joint resolution|concurrent resolution|motion|amendment|confirmation|cloture|in the matter|senate amendment|house amendment|conference report)\b/i.test(t)) return null;
  if (/^[A-Z][a-z]+ing\b/.test(t)) return null;
  if (t.length > 80) return null;
  return t;
}

/** The longest headline a vote gets before it's cut at a word; the full title then goes under it. */
export const HEADLINE_MAX = 110;

/** Bill numbers in a title, as written: "(H.R. 11142)" gives "H.R. 11142". */
function numbersIn(title: string): string[] {
  const out: string[] = [];
  for (const m of title.matchAll(/\(((?:H|S)\.?\s?(?:R|J\.?\s?Res|Con\.?\s?Res|Res)?\.?\s?\d+)\)/gi)) {
    const n = m[1]!.replace(/\s+/g, " ").trim();
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function listWords(items: string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * A short, plain heading for a vote, and the official title when the heading isn't it.
 *  - A House rule ("Providing for consideration of the bill (H.R. 2347)…") reads "Rule for
 *    debating H.R. 2347" (up to three bills named, then "and N more").
 *  - A title that's only a number ("H.R. 2347, as Amended", "H R 4776") uses the bill's name when
 *    `billTitle` (the bills table's title) is one.
 *  - Anything longer than HEADLINE_MAX is cut at a word.
 * The vote's question ("On Passage") isn't part of it; lists show it under the heading.
 */
export function voteHeadline(
  v: { title: string | null; question: string | null; bill_id: string | null; roll_number: number },
  billTitle?: string | null,
): { headline: string; official: string | null } {
  const raw = (v.title ?? "").replace(/\s+/g, " ").trim();
  const base = voteTitle(v);
  const rule = /^providing for (?:further )?consideration of\b/i.test(raw) ? numbersIn(raw) : [];
  if (rule.length > 0) {
    // "The Senate changes to" only when the rule is for one measure: with several, the changes may be to just one.
    const senateChanges = rule.length === 1 ? /^providing for (?:further )?consideration of the (senate|house) amendments? to\b/i.exec(raw) : null;
    const shown = rule.length > 3 ? [...rule.slice(0, 2), `${rule.length - 2} more`] : rule;
    const what = senateChanges ? `the ${senateChanges[1]!.charAt(0).toUpperCase()}${senateChanges[1]!.slice(1).toLowerCase()} changes to ${listWords(shown)}` : listWords(shown);
    return { headline: `Rule for debating ${what}`, official: raw };
  }
  const numberOnly = raw === "" || /^[hs][. ]*((r|res|j[. ]*res|con[. ]*res)[. ]*)?\d+\b[^a-z]*(as amended)?\.?$/i.test(raw);
  const name = numberOnly ? measureName(billTitle) : null;
  if (name) return { headline: name, official: null };
  if (base.length > HEADLINE_MAX) {
    // Keep the last word when the cut falls just after it.
    const cut = base.slice(0, HEADLINE_MAX);
    const space = base[HEADLINE_MAX] === " " ? HEADLINE_MAX : cut.lastIndexOf(" ");
    return { headline: `${(space > HEADLINE_MAX * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.(-]+$/, "")}…`, official: base };
  }
  return { headline: base, official: null };
}

/** Text kept behind a short title: the full title, and the measure it belongs to when that isn't said ("H.J.Res. 210"). */
export interface FullText {
  text: string;
  label?: string;
}

function plainText(s: string | null | undefined): string {
  return (s ?? "").replace(/…$/, "").replace(/\s+/g, " ").trim().replace(/\.$/, "").toLowerCase();
}

/**
 * The first of `candidates` that a reader can't already see in full in `shown` (the headline and the
 * lines under it), for showing behind a short title; null when every one is already on the page.
 */
export function fullTextBeyond(shown: readonly (string | null | undefined)[], candidates: readonly (FullText | null | undefined)[]): FullText | null {
  const seen = shown.map(plainText).filter((s) => s !== "");
  for (const c of candidates) {
    const t = plainText(c?.text);
    if (!c || t === "") continue;
    if (!seen.some((s) => s.includes(t))) return { text: c.text.replace(/\s+/g, " ").trim(), ...(c.label ? { label: c.label } : {}) };
  }
  return null;
}

/**
 * The full text behind a vote's short heading in a list: the official title when the heading cut or
 * renamed it ("Rule for debating H.R. 2347"), else the measure's title when the heading only points
 * to it by number ("H.J. Res. 210", "Motion to Proceed to S.J. Res. 210"). Null when the heading
 * and the lines under it already say it all.
 */
export function voteFullText(
  v: { title: string | null; question: string | null; bill_id: string | null; roll_number: number },
  shown: { headline: string; official: string | null; lines?: readonly (string | null | undefined)[] },
  billTitle?: string | null,
): FullText | null {
  const bill = v.bill_id && billTitle && !measureName(shown.headline) ? { text: billTitle, label: billLabel(v.bill_id) } : null;
  return fullTextBeyond([shown.headline, ...(shown.lines ?? [])], [shown.official ? { text: shown.official } : null, bill]);
}

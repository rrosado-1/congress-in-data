/**
 * Parsers for Congress.gov API v3 bill responses (JSON). Pure functions, no I/O.
 *
 * Written against the documented shapes (LibraryOfCongress/api.congress.gov Documentation/
 * BillEndpoint.md and the committed OpenAPI spec), then checked on Dec 2, 2026 against real
 * responses saved by the probe workflow (probe-bills.yml; test/fixtures/congress-gov/bills/real/).
 * What those showed:
 *  - listings give updateDate and updateDateIncludingText as bare dates ("2026-09-19"); the item
 *    gives both as timestamps ("2026-11-25T14:39:26Z");
 *  - actions come newest first, House actions with actionTime, newest first within a day too;
 *    Senate actions have sourceSystem { name: "Senate" } with no code and no actionCode;
 *  - the same action can be listed twice word for word (H.Res. 9's "Submitted in House");
 *  - committee activity dates are UTC timestamps (an evening referral is the next day in UTC);
 *    activity names vary in case ("Referred To", "Referred to");
 *  - an item leaves out a list's container when the list is empty (S. 5 has no committees).
 * Still unconfirmed: action order across pages (no bill over 250 actions was saved) and the
 * withdrawn-cosponsor fields (none was saved).
 *
 * - list:       { bills: [{ congress, type: "HR", number: "3076", updateDate, ... }], pagination: { count, next } }
 * - item:       { bill: { congress, type, number, title, introducedDate, originChamber, policyArea: { name },
 *                 sponsors: [{ bioguideId, firstName, middleName, lastName, fullName, party, state }],
 *                 latestAction: { actionDate, text, actionTime? }, laws: [{ type: "Public Law", number: "117-108" }],
 *                 actions: { count }, cosponsors: { count, countIncludingWithdrawnCosponsors }, committees: { count },
 *                 updateDate } }
 * - actions:    { actions: [{ actionDate, actionTime?, text, type, actionCode?, sourceSystem: { code, name },
 *                 recordedVotes?: [{ chamber, congress, sessionNumber, rollNumber, date, url }] }], pagination }
 *               newest first (the order is also checked from the dates, see orderActions).
 * - cosponsors: { cosponsors: [{ bioguideId, ..., sponsorshipDate, isOriginalCosponsor, sponsorshipWithdrawnDate? }], pagination }
 * - committees: { committees: [{ systemCode, name, chamber, type, activities: [{ name, date }],
 *                 subcommittees?: [{ systemCode, name, activities }] }] }
 *
 * Every parser throws BillParseError when a required field is missing, so a changed shape stops
 * the bill (it's counted as a failure and retried) rather than storing half of it.
 */
import { billId, voteId } from "../normalize.js";
import { easternDate } from "../time.js";

export type Json = Record<string, unknown>;

export class BillParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillParseError";
  }
}

/** Congress.gov's eight types, as stored (lower case) and in the order the backfill reads them. */
export const BILL_TYPES = ["hr", "s", "hjres", "sjres", "hconres", "sconres", "hres", "sres"] as const;
export type BillType = (typeof BILL_TYPES)[number];

/**
 * Congress.gov's sourceSystem codes and names (BillEndpoint.md, Actions Level). Senate actions
 * come with the name only, so a missing code is looked up from the name.
 */
export const SOURCE_SYSTEMS: Record<number, string> = {
  0: "Senate",
  1: "House committee actions",
  2: "House floor actions",
  9: "Library of Congress",
};

const SOURCE_SYSTEM_CODES = new Map(Object.entries(SOURCE_SYSTEMS).map(([code, name]) => [name.toLowerCase(), Number(code)]));

/** The code for a sourceSystem given only by name ("Senate" -> 0); null for an unknown name. */
export function sourceSystemCode(name: string | null): number | null {
  return name ? (SOURCE_SYSTEM_CODES.get(name.toLowerCase()) ?? null) : null;
}

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const asArray = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : isObject(v) ? [v] : []);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : typeof v === "number" ? String(v) : null);
const int = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*-?\d+\s*$/.test(v) ? Number(v) : Number.NaN;
  return Number.isInteger(n) ? n : null;
};

function need<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new BillParseError(`Congress.gov response is missing ${what}`);
  return value;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD from "2025-01-03" or a timestamp ("2025-01-03T18:05:45Z", read as Eastern time). */
export function dayOf(value: unknown): string | null {
  const s = str(value);
  if (!s) return null;
  if (DATE.test(s)) return s;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return easternDate(new Date(t));
}

/** An instant from an updateDate: a timestamp as given, a bare date as midnight UTC. */
export function instantOf(value: unknown): Date | null {
  const s = str(value);
  if (!s) return null;
  const t = Date.parse(DATE.test(s) ? `${s}T00:00:00Z` : s);
  return Number.isNaN(t) ? null : new Date(t);
}

/** True when an updateDate carries a time ("2025-01-03T08:06:04Z"), false for a bare date. */
export function hasTime(value: string): boolean {
  return !DATE.test(value.trim());
}

function chamberOf(value: unknown): "house" | "senate" | null {
  const s = str(value)?.toLowerCase();
  if (s === "house" || s === "h") return "house";
  if (s === "senate" || s === "s") return "senate";
  return null;
}

function bool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  const s = str(v)?.toLowerCase();
  return s === "true" || s === "y" || s === "yes";
}

function pageCount(json: Json, fallback: number): number {
  const pagination = isObject(json.pagination) ? json.pagination : {};
  return int(pagination.count) ?? fallback;
}

// ---------------------------------------------------------------------------
// List: /bill/{congress}/{type}, /bill/{congress}?fromDateTime=..., /law/{congress}
// ---------------------------------------------------------------------------

export interface ListedBill {
  id: string;
  congress: number;
  billType: BillType;
  number: number;
  /** updateDate as listed: a bare date ("2026-09-19"). */
  updateDate: string;
  /**
   * updateDateIncludingText as listed: also a bare date in real listings, though the
   * documentation's example shows a timestamp. Read as a timestamp when it has one (see needsFetch).
   */
  updateDateIncludingText: string | null;
}

export interface BillListPage {
  bills: ListedBill[];
  /** pagination.count: how many the whole listing holds. */
  count: number;
  /** Entries left out because they name a type this site doesn't store (none are expected). */
  skipped: number;
}

export function parseBillList(json: unknown): BillListPage {
  if (!isObject(json) || !("bills" in json)) throw new BillParseError("Congress.gov bill list has no bills");
  const bills: ListedBill[] = [];
  let skipped = 0;
  for (const b of asArray(json.bills)) {
    const type = str(b.type)?.toLowerCase().replace(/[^a-z]/g, "") ?? "";
    if (!(BILL_TYPES as readonly string[]).includes(type)) {
      skipped += 1;
      continue;
    }
    const congress = need(int(b.congress), "a bill's congress");
    const number = need(int(b.number), "a bill's number");
    bills.push({
      id: billId(congress, type, number),
      congress,
      billType: type as BillType,
      number,
      updateDate: need(str(b.updateDate), `updateDate for ${type} ${number}`),
      updateDateIncludingText: str(b.updateDateIncludingText),
    });
  }
  return { bills, count: pageCount(json, bills.length), skipped };
}

// ---------------------------------------------------------------------------
// Item: /bill/{congress}/{type}/{number}
// ---------------------------------------------------------------------------

/** A sponsor or cosponsor, enough to make a stub members row if congress-legislators lacks them. */
export interface MemberRef {
  bioguideId: string;
  firstName: string;
  lastName: string;
  fullName: string;
}

export interface ParsedBill {
  id: string;
  congress: number;
  billType: BillType;
  number: number;
  title: string | null;
  introducedDate: string | null;
  originChamber: "house" | "senate" | null;
  policyArea: string | null;
  sponsor: MemberRef | null;
  latestActionDate: string | null;
  latestActionText: string | null;
  /** "Public Law 119-21", "Private Law 119-1". */
  laws: string[];
  /** The item's updateDate, as an ISO instant. */
  apiUpdateDate: string;
  counts: {
    actions: number;
    /** Current cosponsors, without withdrawn ones (bills.cosponsor_count). */
    cosponsors: number;
    /** Including withdrawn ones: the cosponsors list is read when this is above 0. */
    cosponsorsIncludingWithdrawn: number;
    committees: number;
  };
}

export function memberRef(m: Json): MemberRef | null {
  const bioguideId = str(m.bioguideId) ?? str(m.bioguideID);
  if (!bioguideId) return null;
  const first = str(m.firstName) ?? "";
  const middle = str(m.middleName);
  const last = str(m.lastName) ?? "";
  // fullName is a display string ("Rep. Maloney, Carolyn B. [D-NY-12]"); the stub keeps plain names.
  const plain = [first, middle, last].filter(Boolean).join(" ");
  return { bioguideId, firstName: first || "?", lastName: last || bioguideId, fullName: plain || str(m.fullName) || bioguideId };
}

function countOf(v: unknown, key = "count"): number {
  return isObject(v) ? (int(v[key]) ?? 0) : 0;
}

export function parseBillItem(json: unknown): ParsedBill {
  const b = isObject(json) && isObject(json.bill) ? json.bill : null;
  if (!b) throw new BillParseError("Congress.gov bill item has no bill");
  const congress = need(int(b.congress), "the bill's congress");
  const type = need(str(b.type), "the bill's type").toLowerCase().replace(/[^a-z]/g, "");
  if (!(BILL_TYPES as readonly string[]).includes(type)) throw new BillParseError(`unknown bill type ${String(b.type)}`);
  const number = need(int(b.number), "the bill's number");
  const updated = need(instantOf(b.updateDate), `updateDate for ${type} ${number}`);
  const sponsors = asArray(b.sponsors);
  const latest = isObject(b.latestAction) ? b.latestAction : {};
  const laws = asArray(b.laws)
    .map((l) => [str(l.type), str(l.number)].filter(Boolean).join(" "))
    .filter((l) => l !== "");
  const cosponsors = isObject(b.cosponsors) ? b.cosponsors : {};
  const current = countOf(cosponsors);
  return {
    id: billId(congress, type, number),
    congress,
    billType: type as BillType,
    number,
    title: str(b.title),
    introducedDate: dayOf(b.introducedDate),
    originChamber: chamberOf(b.originChamber) ?? chamberOf(b.originChamberCode),
    policyArea: isObject(b.policyArea) ? str(b.policyArea.name) : null,
    sponsor: sponsors.length > 0 ? memberRef(sponsors[0]!) : null,
    latestActionDate: dayOf(latest.actionDate),
    latestActionText: str(latest.text),
    laws,
    apiUpdateDate: updated.toISOString(),
    counts: {
      actions: countOf(b.actions),
      cosponsors: current,
      cosponsorsIncludingWithdrawn: Math.max(current, int(cosponsors.countIncludingWithdrawnCosponsors) ?? 0),
      committees: countOf(b.committees),
    },
  };
}

// ---------------------------------------------------------------------------
// Actions: /bill/{congress}/{type}/{number}/actions
// ---------------------------------------------------------------------------

export interface RecordedVote {
  chamber: "House" | "Senate";
  congress: number;
  session: number;
  rollNumber: number;
  /** h-119-1-123, s-119-1-45 */
  voteId: string;
}

export interface ParsedAction {
  date: string;
  /** HH:MM:SS, House actions only. */
  time: string | null;
  text: string;
  type: string | null;
  code: string | null;
  sourceSystem: number | null;
  recordedVotes: RecordedVote[];
  /** The committees the action names (their systemCodes, lower case, sorted); empty when none. */
  committees: string[];
}

/**
 * An action page. An action listed without text (seen in December 2026 on Senate bills introduced
 * the same day, and on a few House resolutions) is left out and counted in withoutText, so one
 * empty entry doesn't stop the whole bill; a page whose every action lacks text is still refused,
 * since that looks like a changed shape rather than a gap in one entry.
 */
export function parseActionsPage(json: unknown): { actions: ParsedAction[]; count: number; withoutText: number } {
  if (!isObject(json) || !("actions" in json)) throw new BillParseError("Congress.gov actions response has no actions");
  const listed = asArray(json.actions);
  const withText = listed.filter((a) => str(a.text) !== null);
  if (listed.length > 0 && withText.length === 0) {
    const date = dayOf(listed[0]!.actionDate);
    throw new BillParseError(`Congress.gov response is missing the text of an action on ${date ?? "an unknown day"} (no action on the page has text)`);
  }
  const actions = withText.map((a): ParsedAction => {
    const date = need(dayOf(a.actionDate), "an action's actionDate");
    const text = need(str(a.text), `the text of an action on ${date}`);
    const time = str(a.actionTime);
    const system = isObject(a.sourceSystem) ? (int(a.sourceSystem.code) ?? sourceSystemCode(str(a.sourceSystem.name))) : null;
    const recordedVotes: RecordedVote[] = [];
    for (const v of asArray(a.recordedVotes)) {
      const chamber = chamberOf(v.chamber);
      const congress = int(v.congress);
      const session = int(v.sessionNumber) ?? int(v.session);
      const roll = int(v.rollNumber);
      if (!chamber || congress === null || session === null || roll === null) {
        throw new BillParseError(`an incomplete recordedVote on ${date}: ${JSON.stringify(v).slice(0, 200)}`);
      }
      recordedVotes.push({
        chamber: chamber === "house" ? "House" : "Senate",
        congress,
        session,
        rollNumber: roll,
        voteId: voteId(chamber, congress, session, roll),
      });
    }
    return {
      date,
      time: time && /^\d{2}:\d{2}(:\d{2})?$/.test(time) ? time : null,
      text,
      type: str(a.type),
      code: str(a.actionCode),
      sourceSystem: system,
      recordedVotes,
      committees: [...new Set(asArray(a.committees).map((c) => str(c.systemCode)?.toLowerCase()).filter((c): c is string => !!c))].sort(),
    };
  });
  return { actions, count: pageCount(json, listed.length), withoutText: listed.length - withText.length };
}

/** One stored bill_actions row (bill_id added by the store). */
export interface BillActionRow {
  seq: number;
  action_date: string;
  action_time: string | null;
  source_system: number | null;
  action_code: string | null;
  type: string | null;
  text: string;
  vote_ids: string[] | null;
  /** The committees the action names (systemCodes); null when none. Part of the duplicate key. */
  committee_codes: string[] | null;
}

/**
 * All of a bill's actions, in the order Congress.gov returned them across pages, to rows oldest
 * first. Congress.gov lists newest first (as PR 6's actionsFromCongressGov assumes); if a response
 * ever comes oldest first (its first date earlier than its last), it's kept as is. The same step
 * recorded twice by one source system (same date, time, code, text and committees) is stored once,
 * with the roll calls of both; the unique key on bill_actions would refuse the second anyway. The
 * same words from two committees ("Committee Consideration and Mark-up Session Held" by each, on
 * one day) are two steps.
 */
export function orderActions(actions: readonly ParsedAction[]): { rows: BillActionRow[]; duplicates: number } {
  const first = actions[0]?.date ?? "";
  const last = actions.at(-1)?.date ?? "";
  const oldestFirst = first < last ? [...actions] : [...actions].reverse();
  const rows: BillActionRow[] = [];
  const seen = new Map<string, BillActionRow>();
  let duplicates = 0;
  for (const a of oldestFirst) {
    const key = JSON.stringify([a.date, a.time, a.code, a.sourceSystem, a.text, a.committees]);
    const votes = a.recordedVotes.map((v) => v.voteId);
    const earlier = seen.get(key);
    if (earlier) {
      duplicates += 1;
      const merged = [...new Set([...(earlier.vote_ids ?? []), ...votes])];
      earlier.vote_ids = merged.length > 0 ? merged : null;
      continue;
    }
    const row: BillActionRow = {
      seq: rows.length,
      action_date: a.date,
      action_time: a.time,
      source_system: a.sourceSystem,
      action_code: a.code,
      type: a.type,
      text: a.text,
      vote_ids: votes.length > 0 ? [...new Set(votes)] : null,
      committee_codes: a.committees.length > 0 ? [...a.committees] : null,
    };
    seen.set(key, row);
    rows.push(row);
  }
  return { rows, duplicates };
}

// ---------------------------------------------------------------------------
// Cosponsors: /bill/{congress}/{type}/{number}/cosponsors
// ---------------------------------------------------------------------------

export interface ParsedCosponsor {
  member: MemberRef;
  sponsorshipDate: string | null;
  isOriginal: boolean;
  withdrawnDate: string | null;
}

export function parseCosponsorsPage(json: unknown): { cosponsors: ParsedCosponsor[]; count: number } {
  if (!isObject(json) || !("cosponsors" in json)) throw new BillParseError("Congress.gov cosponsors response has no cosponsors");
  const cosponsors = asArray(json.cosponsors).map((c): ParsedCosponsor => ({
    member: need(memberRef(c), "a cosponsor's bioguideId"),
    sponsorshipDate: dayOf(c.sponsorshipDate),
    isOriginal: bool(c.isOriginalCosponsor),
    withdrawnDate: dayOf(c.sponsorshipWithdrawnDate),
  }));
  // pagination.count leaves out withdrawn cosponsors, who are on the pages too: page by the larger.
  const pagination = isObject(json.pagination) ? json.pagination : {};
  const withWithdrawn = int(pagination.countIncludingWithdrawnCosponsors) ?? 0;
  return { cosponsors, count: Math.max(pageCount(json, cosponsors.length), withWithdrawn) };
}

/**
 * One row per member (bill_cosponsors' key). A member listed twice (withdrew, then signed on
 * again) keeps the entry that's still standing, else the latest.
 */
export function dedupeCosponsors(list: readonly ParsedCosponsor[]): ParsedCosponsor[] {
  const byMember = new Map<string, ParsedCosponsor>();
  for (const c of list) {
    const prev = byMember.get(c.member.bioguideId);
    if (!prev) byMember.set(c.member.bioguideId, c);
    else if (prev.withdrawnDate && (!c.withdrawnDate || (c.sponsorshipDate ?? "") > (prev.sponsorshipDate ?? ""))) byMember.set(c.member.bioguideId, c);
  }
  return [...byMember.values()];
}

// ---------------------------------------------------------------------------
// Committees: /bill/{congress}/{type}/{number}/committees
// ---------------------------------------------------------------------------

export interface BillCommitteeRow {
  committee_code: string;
  /** "Referred to", "Reported by", "Markup by", ... (normalized: see committeeActivity). */
  activity: string;
  activity_date: string;
}

/**
 * An activity name as stored: spaces collapsed, lower case but the first letter. Congress.gov
 * writes the same activity in different cases ("Referred To" for a committee, "Referred to" for a
 * subcommittee; "Hearings By (subcommittee)"), and the key would otherwise keep both.
 */
export function committeeActivity(name: string): string {
  const plain = name.replace(/\s+/g, " ").trim().toLowerCase();
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

/**
 * Committee and subcommittee activities, flattened to bill_committees rows (unique by key). An
 * activity listed without a date (seen in December 2026, e.g. on H.R. 8800) is left out and
 * counted in withoutDate; a page where every activity lacks a date is still refused.
 */
export function parseCommitteesPage(json: unknown): { committees: BillCommitteeRow[]; count: number; withoutDate: number } {
  if (!isObject(json) || !("committees" in json)) throw new BillParseError("Congress.gov committees response has no committees");
  const rows = new Map<string, BillCommitteeRow>();
  let activities = 0;
  let withoutDate = 0;
  let firstUndated: string | null = null;
  const add = (unit: Json) => {
    const code = need(str(unit.systemCode), "a committee's systemCode").toLowerCase();
    for (const a of asArray(unit.activities)) {
      const activity = committeeActivity(need(str(a.name), `an activity name for ${code}`));
      activities += 1;
      const date = dayOf(a.date);
      if (date === null) {
        withoutDate += 1;
        firstUndated ??= code;
        continue;
      }
      rows.set(`${code}|${activity}|${date}`, { committee_code: code, activity, activity_date: date });
    }
  };
  const top = asArray(json.committees);
  for (const c of top) {
    add(c);
    for (const sub of asArray(c.subcommittees)) add(sub);
  }
  if (activities > 0 && withoutDate === activities) {
    throw new BillParseError(`Congress.gov response is missing an activity date for ${firstUndated} (no activity on the page has a date)`);
  }
  return { committees: [...rows.values()], count: pageCount(json, top.length), withoutDate };
}

// ---------------------------------------------------------------------------
// Rebuilding PR 6's input from stored rows.
// ---------------------------------------------------------------------------

/**
 * The shape PR 6's deriveBillStatus reads (its BillAction), rebuilt from bill_actions rows oldest
 * first: the same values actionsFromCongressGov makes from the API's actions, so status can be
 * recomputed from the database without asking Congress.gov again.
 */
export interface StatusAction {
  date: string;
  text: string;
  code: string | null;
  sourceSystem: { code: number; name?: string } | null;
  recordedVotes: { chamber: string; congress: number; session: number; rollNumber: number }[];
}

export function statusActionsFromRows(rows: readonly Pick<BillActionRow, "seq" | "action_date" | "text" | "action_code" | "source_system" | "vote_ids">[]): StatusAction[] {
  return [...rows]
    .sort((a, b) => a.seq - b.seq)
    .map((r) => ({
      date: typeof r.action_date === "string" ? r.action_date : new Date(r.action_date as unknown as Date).toISOString().slice(0, 10),
      text: r.text,
      code: r.action_code,
      sourceSystem: r.source_system === null ? null : { code: r.source_system, ...(SOURCE_SYSTEMS[r.source_system] ? { name: SOURCE_SYSTEMS[r.source_system] } : {}) },
      recordedVotes: (r.vote_ids ?? []).map((id) => {
        const m = /^([hs])-(\d+)-(\d+)-(\d+)$/.exec(id);
        if (!m) throw new BillParseError(`stored vote ID ${id} isn't h-/s-congress-session-roll`);
        return { chamber: m[1] === "h" ? "House" : "Senate", congress: Number(m[2]), session: Number(m[3]), rollNumber: Number(m[4]) };
      }),
    }));
}

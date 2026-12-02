/**
 * What the committee step reads from each source, and the parsers that turn each file into it.
 * Written against the probe's files of Dec 2, 2026 (test/fixtures/committees/, README there).
 *
 * Each parser returns codes as Congress.gov systemCodes (codes.ts), skips and counts any entry it
 * can't read (with where, never the entry's content), so one odd entry doesn't stop the night's
 * load, and throws only when the document as a whole isn't the expected shape (then nothing is
 * written).
 */
import { normalizeCode, systemCodeFor, systemCodeForMembershipKey, type CommitteeChamber } from "./codes.js";

/** A committee or subcommittee as congress-legislators' committees-current.json lists it. */
export interface LegislatorsCommittee {
  code: string;
  chamber: CommitteeChamber;
  /** A committee's formal name ("House Committee on the Judiciary"); a subcommittee's short one ("Courts"). */
  name: string;
  /** For a subcommittee, its committee's code. */
  parentCode: string | null;
  url: string | null;
  jurisdiction: string | null;
}

/** A member's role on a roster, from the file's title (see normalizeTitle). */
export type CommitteeTitle = "chair" | "vice_chair" | "co_chair" | "ranking_member" | "ex_officio";

/** One member on one committee's or subcommittee's roster, from committee-membership-current.json. */
export interface RosterEntry {
  committeeCode: string;
  bioguideId: string;
  /** The roster's side (the file's `party`: majority or minority), not the member's party. */
  side: "majority" | "minority" | null;
  /** Rank within the side; null when the file gives none. */
  rank: number | null;
  title: CommitteeTitle | null;
}

/** A committee or subcommittee as Congress.gov's /committee/{congress}/{chamber} lists it. */
export interface CongressGovCommittee {
  code: string;
  chamber: CommitteeChamber;
  /** Congress.gov's shorter name ("Judiciary Committee"). */
  name: string;
  /** committeeTypeCode: Standing, Select, Special, Joint, Subcommittee, Task Force, Commission or Caucus, Other. */
  type: string | null;
  parentCode: string | null;
  /**
   * False for a subcommittee found only in its committee's `subcommittees` on this page (the Senate
   * list of Dec 2, 2026 had four: sscm39, ssju27, ssga19, ssap07). It has no type; a listed entry
   * for the same code, on any page, wins.
   */
  listed: boolean;
}

export interface Skipped {
  reason: string;
  /** Where in the file, for the run summary (an index or a key); never the entry's content. */
  at: string;
}

export interface ParsedFile<T> {
  items: T[];
  skipped: Skipped[];
  /** Entries kept with something left out (an unknown title or side); same form as skipped. */
  notes: Skipped[];
}

/** One page of a Congress.gov list, with what paging needs. */
export interface ParsedPage<T> extends ParsedFile<T> {
  /** pagination.count: the list's length as Congress.gov reports it; null when absent. */
  count: number | null;
  /** Entries in the page's committees array (what the next page's offset moves by). */
  entries: number;
}

export interface CommitteeParsers {
  legislatorsCommittees(doc: unknown): ParsedFile<LegislatorsCommittee>;
  membership(doc: unknown): ParsedFile<RosterEntry>;
  congressGovList(doc: unknown): ParsedPage<CongressGovCommittee>;
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

const CONGRESS_GOV_CHAMBERS: Record<string, CommitteeChamber> = { House: "house", Senate: "senate", Joint: "joint" };
const LEGISLATORS_CHAMBERS: Record<string, CommitteeChamber> = { house: "house", senate: "senate", joint: "joint" };

/**
 * The roster's titles, normalized: Chairman, Chairwoman, Chair -> chair; Vice Chairman, Vice
 * Chairwoman, Vice Chair -> vice_chair; Cochairman (and co-chair forms) -> co_chair; Ranking
 * Member -> ranking_member; Ex Officio -> ex_officio. Case and spacing are ignored. Anything else
 * is null (the caller notes it). The site words them itself (Chair, Ranking member...).
 */
export function normalizeTitle(raw: string): CommitteeTitle | null {
  const t = raw.trim().toLowerCase().replace(/[\s-]+/g, " ");
  const chair = /^(chair|chairman|chairwoman|chairperson)$/;
  if (chair.test(t)) return "chair";
  if (t.startsWith("vice ") && chair.test(t.slice(5))) return "vice_chair";
  if (/^co ?(chair|chairman|chairwoman|chairperson)$/.test(t)) return "co_chair";
  if (t === "ranking member") return "ranking_member";
  if (t === "ex officio") return "ex_officio";
  return null;
}

/**
 * A Congress.gov name with a repeated last word collapsed: the Senate list of Dec 2, 2026 names
 * ssev10 "Clean Air, Climate, and Nuclear Innovation and Safety Subcommittee Subcommittee", in its
 * own entry and nested under ssev00. Only the final word, compared ignoring case.
 */
export function cleanCommitteeName(name: string): string {
  return name.replace(/\s+/g, " ").replace(/\b([A-Za-z]+)(?: \1)+$/i, "$1");
}

/** One page of /committee/{congress}/{chamber}: its listed committees and subcommittees, and those only nested on the page. */
export function parseCongressGovCommitteeList(doc: unknown): ParsedPage<CongressGovCommittee> {
  if (!isObj(doc) || !Array.isArray(doc.committees)) throw new Error("Congress.gov committee list: no committees array");
  const pagination = isObj(doc.pagination) ? doc.pagination : {};
  const count = typeof pagination.count === "number" && Number.isInteger(pagination.count) && pagination.count >= 0 ? pagination.count : null;
  const items: CongressGovCommittee[] = [];
  const skipped: Skipped[] = [];
  const listed = new Set<string>();
  const nested: { raw: unknown; parent: CongressGovCommittee; at: string }[] = [];

  doc.committees.forEach((raw: unknown, i: number) => {
    const at = `committees[${i}]`;
    if (!isObj(raw)) return skipped.push({ reason: "not an object", at });
    const code = normalizeCode(raw.systemCode);
    if (!code) return skipped.push({ reason: "no systemCode", at });
    const chamber = typeof raw.chamber === "string" ? CONGRESS_GOV_CHAMBERS[raw.chamber] : undefined;
    if (!chamber) return skipped.push({ reason: "unknown chamber", at });
    const rawName = text(raw.name);
    if (!rawName) return skipped.push({ reason: "no name", at });
    const name = cleanCommitteeName(rawName);
    let parentCode: string | null = null;
    if (raw.parent !== undefined && raw.parent !== null) {
      parentCode = isObj(raw.parent) ? normalizeCode(raw.parent.systemCode) : null;
      if (!parentCode) return skipped.push({ reason: "unreadable parent", at });
    }
    const item: CongressGovCommittee = { code, chamber, name, type: text(raw.committeeTypeCode), parentCode, listed: true };
    items.push(item);
    listed.add(code);
    if (Array.isArray(raw.subcommittees)) raw.subcommittees.forEach((sub: unknown, j: number) => nested.push({ raw: sub, parent: item, at: `${at}.subcommittees[${j}]` }));
  });

  const added = new Set<string>();
  for (const { raw, parent, at } of nested) {
    const code = isObj(raw) ? normalizeCode(raw.systemCode) : null;
    const rawName = isObj(raw) ? text(raw.name) : null;
    const name = rawName === null ? null : cleanCommitteeName(rawName);
    if (!code || !name) {
      skipped.push({ reason: "unreadable subcommittee", at });
      continue;
    }
    if (listed.has(code) || added.has(code)) continue;
    added.add(code);
    items.push({ code, chamber: parent.chamber, name, type: null, parentCode: parent.code, listed: false });
  }
  return { items, skipped, notes: [], count, entries: doc.committees.length };
}

/** congress-legislators' committees-current.json: committees with their subcommittees nested. */
export function parseLegislatorsCommittees(doc: unknown): ParsedFile<LegislatorsCommittee> {
  if (!Array.isArray(doc)) throw new Error("committees-current.json: not an array");
  const items: LegislatorsCommittee[] = [];
  const skipped: Skipped[] = [];
  doc.forEach((raw: unknown, i: number) => {
    const at = `[${i}]`;
    if (!isObj(raw)) return skipped.push({ reason: "not an object", at });
    const chamber = typeof raw.type === "string" ? LEGISLATORS_CHAMBERS[raw.type] : undefined;
    if (!chamber) return skipped.push({ reason: "unknown type", at });
    const id = text(raw.thomas_id);
    const code = id ? systemCodeFor(id) : null;
    if (!id || !code) return skipped.push({ reason: "unreadable thomas_id", at });
    const name = text(raw.name);
    if (!name) return skipped.push({ reason: "no name", at });
    items.push({ code, chamber, name, parentCode: null, url: text(raw.url), jurisdiction: text(raw.jurisdiction) });
    if (raw.subcommittees === undefined) return;
    if (!Array.isArray(raw.subcommittees)) return skipped.push({ reason: "subcommittees not an array", at });
    raw.subcommittees.forEach((sub: unknown, j: number) => {
      const subAt = `${at}.subcommittees[${j}]`;
      const subId = isObj(sub) ? text(sub.thomas_id) : null;
      const subCode = subId ? systemCodeFor(id, subId) : null;
      const subName = isObj(sub) ? text(sub.name) : null;
      if (!subCode || !subName) return skipped.push({ reason: "unreadable subcommittee", at: subAt });
      items.push({ code: subCode, chamber, name: subName, parentCode: code, url: null, jurisdiction: null });
    });
  });
  return { items, skipped, notes: [] };
}

/** congress-legislators' committee-membership-current.json: a map from committee ID to its roster. */
export function parseMembership(doc: unknown): ParsedFile<RosterEntry> {
  if (!isObj(doc)) throw new Error("committee-membership-current.json: not an object");
  const items: RosterEntry[] = [];
  const skipped: Skipped[] = [];
  const notes: Skipped[] = [];
  for (const [key, rows] of Object.entries(doc)) {
    const committeeCode = systemCodeForMembershipKey(key);
    if (!committeeCode) {
      skipped.push({ reason: "unreadable committee key", at: key });
      continue;
    }
    if (!Array.isArray(rows)) {
      skipped.push({ reason: "roster not an array", at: key });
      continue;
    }
    rows.forEach((raw: unknown, i: number) => {
      const at = `${key}[${i}]`;
      if (!isObj(raw)) return skipped.push({ reason: "not an object", at });
      const bioguideId = typeof raw.bioguide === "string" && /^[A-Z][0-9]{6}$/.test(raw.bioguide) ? raw.bioguide : null;
      if (!bioguideId) return skipped.push({ reason: "no bioguide ID", at });
      const side = raw.party === "majority" || raw.party === "minority" ? raw.party : null;
      if (side === null) notes.push({ reason: "no majority or minority side", at });
      const rank = typeof raw.rank === "number" && Number.isInteger(raw.rank) && raw.rank > 0 ? raw.rank : null;
      let title: CommitteeTitle | null = null;
      if (raw.title !== undefined && raw.title !== null) {
        title = typeof raw.title === "string" ? normalizeTitle(raw.title) : null;
        if (title === null) notes.push({ reason: "unknown title", at });
      }
      items.push({ committeeCode, bioguideId, side, rank, title });
    });
  }
  return { items, skipped, notes };
}

export const committeeParsers: CommitteeParsers = {
  legislatorsCommittees: parseLegislatorsCommittees,
  membership: parseMembership,
  congressGovList: parseCongressGovCommitteeList,
};

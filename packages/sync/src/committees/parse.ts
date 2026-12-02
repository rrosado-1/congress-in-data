/**
 * What the committee step reads from each source, and the parsers that turn each file into it.
 *
 * TODO(PR 12, after the probe): the three parsers below are not written yet. The real shapes of
 * Congress.gov's /committee/{congress}/{chamber} list and of congress-legislators'
 * committees-current.json and committee-membership-current.json are unverified (the sandbox that
 * wrote this couldn't reach either source). Run Actions > "Probe Congress.gov bills and
 * committees" with `committees`, save its files under test/fixtures/committees/ (byte for byte,
 * with a README like test/fixtures/congress-gov/bills/README.md), and write each parser against
 * them, with tests on the fixtures. Until then each throws CommitteeParserPendingError, so the
 * nightly step records `{ error }` in sync_runs.summary.committees and writes nothing.
 *
 * Each parser must:
 * - return codes as Congress.gov systemCodes (normalizeCode / systemCodeFor in codes.ts);
 * - skip, and count in `skipped` with a reason, any entry it can't read, rather than throw, so one
 *   odd entry doesn't stop the night's load; and throw only when the document as a whole isn't the
 *   expected shape (then nothing is written).
 */
import type { CommitteeChamber } from "./codes.js";

/** A committee or subcommittee as congress-legislators' committees-current.json lists it. */
export interface LegislatorsCommittee {
  /** systemCode: the committee's ID in lower case plus 00, or plus the subcommittee's ID. */
  code: string;
  chamber: CommitteeChamber;
  /** The formal name ("House Committee on the Judiciary"). */
  name: string;
  /** For a subcommittee, its committee's code. */
  parentCode: string | null;
  url: string | null;
  jurisdiction: string | null;
}

/** One member on one committee's or subcommittee's roster, from committee-membership-current.json. */
export interface RosterEntry {
  committeeCode: string;
  bioguideId: string;
  /** The roster's side (the file's majority or minority), not the member's party. */
  side: "majority" | "minority" | null;
  /** Rank within the side; null when the file gives none (ex officio members). */
  rank: number | null;
  /** As given: Chairman, Ranking Member, Ex Officio...; null for most members. */
  title: string | null;
}

/** A committee or subcommittee as Congress.gov's /committee/{congress}/{chamber} lists it. */
export interface CongressGovCommittee {
  code: string;
  chamber: CommitteeChamber;
  /** Congress.gov's shorter name ("Judiciary Committee"). */
  name: string;
  /** committeeTypeCode (Standing, Select, Subcommittee...). */
  type: string | null;
  parentCode: string | null;
}

export interface Skipped {
  reason: string;
  /** Where in the file, for the run summary (an index or a key); never the entry's content. */
  at: string;
}

export interface ParsedFile<T> {
  items: T[];
  skipped: Skipped[];
}

/** One page of a Congress.gov list, with what paging needs. */
export interface ParsedPage<T> extends ParsedFile<T> {
  /** pagination.count: every item of the list, across pages; null when absent. */
  count: number | null;
}

export interface CommitteeParsers {
  legislatorsCommittees(doc: unknown): ParsedFile<LegislatorsCommittee>;
  membership(doc: unknown): ParsedFile<RosterEntry>;
  congressGovList(doc: unknown): ParsedPage<CongressGovCommittee>;
}

export class CommitteeParserPendingError extends Error {
  constructor(source: string) {
    super(`the ${source} parser isn't written yet: it waits for the probe's fixtures (src/committees/parse.ts)`);
    this.name = "CommitteeParserPendingError";
  }
}

/** TODO(PR 12, after the probe): parse committees-current.json against its fixture. */
export function parseLegislatorsCommittees(_doc: unknown): ParsedFile<LegislatorsCommittee> {
  throw new CommitteeParserPendingError("congress-legislators committees-current.json");
}

/** TODO(PR 12, after the probe): parse committee-membership-current.json against its fixture. */
export function parseMembership(_doc: unknown): ParsedFile<RosterEntry> {
  throw new CommitteeParserPendingError("congress-legislators committee-membership-current.json");
}

/**
 * TODO(PR 12, after the probe): parse one page of /committee/{congress}/{chamber} against its
 * fixtures. Settle there whether subcommittees are list items of their own or only nested under
 * their committee (if only nested, return them as items too, with parentCode set).
 */
export function parseCongressGovCommitteeList(_doc: unknown): ParsedPage<CongressGovCommittee> {
  throw new CommitteeParserPendingError("Congress.gov /committee list");
}

export const committeeParsers: CommitteeParsers = {
  legislatorsCommittees: parseLegislatorsCommittees,
  membership: parseMembership,
  congressGovList: parseCongressGovCommitteeList,
};

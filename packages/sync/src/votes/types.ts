import type { Chamber } from "../normalize.js";

export interface Totals {
  yea: number;
  nay: number;
  present: number;
  not_voting: number;
}

/** One line of an election's totals-by-candidate, e.g. { candidate: "Johnson (LA)", total: 218 }. */
export interface CandidateTotal {
  candidate: string;
  total: number;
}

/** One voter as the source publishes them, before mapping to a bioguide ID. */
export interface SourceVoter {
  /** House: bioguide ID (Clerk name-id). Senate: lis_member_id. */
  sourceId: string;
  name: string;
  /** Party letter as printed on the roll call at the time (D, R, I, ...). */
  party: string;
  state: string;
  rawPosition: string;
}

/** A roll call as parsed from its source file, before validation. */
export interface ParsedVote {
  chamber: Chamber;
  congress: number;
  session: number;
  rollNumber: number;
  votedAt: Date;
  question: string | null;
  title: string | null;
  result: string | null;
  majorityRequired: string | null;
  billId: string | null;
  amendmentRef: string | null;
  /** Nomination numbers (PN...), comma-separated for en bloc votes. Non-null marks a nomination vote. */
  nominationRef: string | null;
  tieBreaker: { by_whom: string; vote: string } | null;
  /** Totals as printed by the source; member positions are checked against these. */
  totals: Totals;
  /** House only: the Clerk's per-party totals, keyed by party name as printed. */
  totalsByParty: Record<string, Totals> | null;
  /**
   * Set for an election (the Speaker election): members vote for candidates by name, so
   * rawPosition is the candidate as written and these are the official totals by candidate.
   * Null for ordinary roll calls.
   */
  candidateTotals: CandidateTotal[] | null;
  /** Free-form source details worth keeping (vote type, raw bill number). */
  extra: Record<string, string>;
  voters: SourceVoter[];
  sourceUrl: string;
  sourceModifiedAt: Date | null;
  /** Problems found while parsing that should keep the vote from publishing. */
  problems: string[];
}

export const EMPTY_TOTALS: Totals = { yea: 0, nay: 0, present: 0, not_voting: 0 };

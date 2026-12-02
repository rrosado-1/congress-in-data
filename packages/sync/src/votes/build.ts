/**
 * Turns a parsed roll call into database rows and decides whether it can be published.
 *
 * A vote is published only if:
 * - every voter maps to a bioguide ID we have (House: the Clerk's name-id; Senate: lis_member_id),
 * - every position is one we recognize,
 * - nobody appears twice,
 * - the positions add up to the source's own totals (and, for the House, the Clerk's per-party totals),
 * - the parser found no other problem.
 * Otherwise it is stored as quarantined with the reasons, and the site hides it.
 *
 * Elections (the Speaker election) are checked the same way, except that each member's choice is
 * a candidate's name: the counts by candidate must match the Clerk's totals-by-candidate. Their
 * rows go to election_votes, not member_votes, so they never enter party statistics (yea/nay
 * tallies, unity, breaking with the party).
 *
 * Party grouping: party_at_vote is the letter printed on the roll call itself. caucus_at_vote is the
 * party the member caucused with on the vote's date, from congress-legislators party/caucus periods:
 * the period's caucus if it has one, otherwise its party. An independent with no caucus on record
 * stays "I" and is shown as their own group.
 */
import { partyLetter } from "../sources/congress-legislators.js";
import { normalizePosition, voteId, type VotePosition } from "../normalize.js";
import { easternDate } from "../time.js";
import { ELECTION_NOT_VOTING, ELECTION_PRESENT } from "../sources/house-clerk.js";
import type { CandidateTotal, ParsedVote, Totals } from "./types.js";

export interface PartyPeriod {
  start: string;
  end: string | null;
  party: string;
  caucus: string | null;
}

export interface MemberIndex {
  /** bioguide -> dated party periods, sorted by start */
  periods: Map<string, PartyPeriod[]>;
  /** lis_id -> bioguide */
  byLis: Map<string, string>;
}

export interface MemberVoteRow {
  vote_id: string;
  bioguide_id: string;
  position: VotePosition;
  raw_position: string;
  party_at_vote: string;
  caucus_at_vote: string;
  state_at_vote: string;
}

/** One member's choice in an election (votes.kind = 'election'). */
export interface ElectionVoteRow {
  vote_id: string;
  bioguide_id: string;
  candidate: string;
  party_at_vote: string;
  caucus_at_vote: string;
  state_at_vote: string;
}

export type VoteKind = "roll_call" | "election";

export interface BuiltVote {
  id: string;
  kind: VoteKind;
  parsed: ParsedVote;
  /** member_votes rows; empty for an election. */
  rows: MemberVoteRow[];
  /** election_votes rows; empty for an ordinary roll call. */
  electionRows: ElectionVoteRow[];
  counted: Totals;
  status: "published" | "quarantined";
  problems: string[];
  /** Not fatal: e.g. roll call party letter differs from congress-legislators for that date. */
  warnings: string[];
}

/** The period covering a date; on overlapping boundary days the later-starting period wins. */
export function periodOn(periods: PartyPeriod[] | undefined, date: string): PartyPeriod | null {
  if (!periods) return null;
  let found: PartyPeriod | null = null;
  for (const p of periods) {
    if (p.start <= date && (p.end === null || date <= p.end)) {
      if (!found || p.start > found.start) found = p;
    }
  }
  return found;
}

const CLERK_PARTY_LETTERS: Record<string, string> = { Republican: "R", Democratic: "D", Democrat: "D", Independent: "I" };

function tally(rows: { position: VotePosition }[]): Totals {
  const t: Totals = { yea: 0, nay: 0, present: 0, not_voting: 0 };
  for (const r of rows) t[r.position] += 1;
  return t;
}

function sameTotals(a: Totals, b: Totals): boolean {
  return a.yea === b.yea && a.nay === b.nay && a.present === b.present && a.not_voting === b.not_voting;
}

export function fmtTotals(t: Totals): string {
  return `${t.yea}-${t.nay}, ${t.present} present, ${t.not_voting} not voting`;
}

interface MappedVoter {
  bioguide: string;
  raw: string;
  party: string;
  caucus: string;
  state: string;
}

/**
 * Maps each voter to a bioguide ID and the party and caucus they count with on the vote's date.
 * Unknown voters and duplicates become problems; mismatched party letters become warnings.
 */
function mapVoters(parsed: ParsedVote, index: MemberIndex, date: string, problems: string[], warnings: string[]): MappedVoter[] {
  const out: MappedVoter[] = [];
  const seen = new Set<string>();
  const unmatched: string[] = [];
  for (const voter of parsed.voters) {
    const bioguide = parsed.chamber === "house" ? voter.sourceId : index.byLis.get(voter.sourceId);
    if (!bioguide || !index.periods.has(bioguide)) {
      unmatched.push(`${voter.name || "?"} (${voter.sourceId || "no id"})`);
      continue;
    }
    if (seen.has(bioguide)) {
      problems.push(`${bioguide} appears twice`);
      continue;
    }
    seen.add(bioguide);
    const period = periodOn(index.periods.get(bioguide), date);
    const party = voter.party || (period ? partyLetter(period.party) : "?");
    let caucus = party;
    if (period) {
      caucus = partyLetter(period.caucus ?? period.party);
      if (partyLetter(period.party) !== party) {
        warnings.push(`${bioguide}: roll call says ${party}, congress-legislators says ${partyLetter(period.party)} on ${date}`);
      }
    } else {
      warnings.push(`${bioguide}: no congress-legislators party period covers ${date}; using roll call party ${party}`);
    }
    out.push({ bioguide, raw: voter.rawPosition, party, caucus, state: voter.state });
  }
  // New members aren't in congress-legislators until its volunteers add them; the vote stays
  // quarantined and is retried after the next member refresh (see jobs/votes.ts).
  if (unmatched.length > 0) problems.push(`${UNMAPPED_VOTERS} ${unmatched.length} voter(s): ${unmatched.slice(0, 5).join(", ")}`);
  return out;
}

/** Start of the quarantine reason for votes with voters congress-legislators doesn't list yet. */
export const UNMAPPED_VOTERS = "no member record for";

/** "Present" and "Not Voting" in an election, as yea/nay-style totals; everything else is a candidate. */
function electionCounted(rows: ElectionVoteRow[]): Totals {
  const t: Totals = { yea: 0, nay: 0, present: 0, not_voting: 0 };
  for (const r of rows) {
    const c = r.candidate.toLowerCase();
    if (c === ELECTION_PRESENT.toLowerCase()) t.present += 1;
    else if (c === ELECTION_NOT_VOTING.toLowerCase()) t.not_voting += 1;
  }
  return t;
}

/** Differences between members' choices and the official totals by candidate (empty = they agree). */
export function compareCandidateTotals(choices: string[], official: CandidateTotal[]): string[] {
  const counted = new Map<string, number>();
  for (const c of choices) counted.set(c, (counted.get(c) ?? 0) + 1);
  const diffs: string[] = [];
  const listed = new Set<string>();
  for (const { candidate, total } of official) {
    listed.add(candidate);
    const mine = counted.get(candidate) ?? 0;
    if (mine !== total) diffs.push(`${candidate}: ${mine} member choice(s) vs official total ${total}`);
  }
  for (const [candidate, n] of counted) if (!listed.has(candidate)) diffs.push(`${candidate}: ${n} member choice(s), not in the official totals`);
  return diffs;
}

function buildElection(parsed: ParsedVote, index: MemberIndex, id: string, date: string): BuiltVote {
  const problems = [...parsed.problems];
  const warnings: string[] = [];
  const mapped = mapVoters(parsed, index, date, problems, warnings);
  const electionRows: ElectionVoteRow[] = [];
  for (const m of mapped) {
    const candidate = m.raw.trim();
    if (!candidate) {
      problems.push(`${m.bioguide} has no recorded choice`);
      continue;
    }
    electionRows.push({ vote_id: id, bioguide_id: m.bioguide, candidate, party_at_vote: m.party, caucus_at_vote: m.caucus, state_at_vote: m.state });
  }
  if (problems.length === 0) {
    const diffs = compareCandidateTotals(electionRows.map((r) => r.candidate), parsed.candidateTotals ?? []);
    if (diffs.length > 0) problems.push(`choices don't match the official totals by candidate: ${diffs.slice(0, 5).join("; ")}`);
  }
  return {
    id,
    kind: "election",
    parsed,
    rows: [],
    electionRows,
    counted: electionCounted(electionRows),
    status: problems.length === 0 ? "published" : "quarantined",
    problems,
    warnings,
  };
}

export function buildVote(parsed: ParsedVote, index: MemberIndex): BuiltVote {
  const id = voteId(parsed.chamber, parsed.congress, parsed.session, parsed.rollNumber);
  const date = easternDate(parsed.votedAt);
  if (parsed.candidateTotals) return buildElection(parsed, index, id, date);

  const problems = [...parsed.problems];
  const warnings: string[] = [];
  const rows: MemberVoteRow[] = [];
  const unknownPositions = new Set<string>();

  for (const m of mapVoters(parsed, index, date, problems, warnings)) {
    const position = normalizePosition(m.raw);
    if (!position) {
      unknownPositions.add(m.raw);
      continue;
    }
    rows.push({
      vote_id: id,
      bioguide_id: m.bioguide,
      position,
      raw_position: m.raw,
      party_at_vote: m.party,
      caucus_at_vote: m.caucus,
      state_at_vote: m.state,
    });
  }

  if (unknownPositions.size > 0) problems.push(`unrecognized position(s): ${[...unknownPositions].slice(0, 5).join(", ")}`);

  const counted = tally(rows);
  if (problems.length === 0 && !sameTotals(counted, parsed.totals)) {
    problems.push(`member positions (${fmtTotals(counted)}) don't match the official totals (${fmtTotals(parsed.totals)})`);
  }
  if (problems.length === 0 && parsed.totalsByParty) {
    for (const [name, official] of Object.entries(parsed.totalsByParty)) {
      const letter = CLERK_PARTY_LETTERS[name] ?? partyLetter(name);
      const mine = tally(rows.filter((r) => r.party_at_vote === letter));
      if (!sameTotals(mine, official)) {
        problems.push(`${name} positions (${fmtTotals(mine)}) don't match the Clerk's ${name} totals (${fmtTotals(official)})`);
      }
    }
  }

  return { id, kind: "roll_call", parsed, rows, electionRows: [], counted, status: problems.length === 0 ? "published" : "quarantined", problems, warnings };
}

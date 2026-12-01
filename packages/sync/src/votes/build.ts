/**
 * Turns a parsed roll call into database rows and decides whether it can be published.
 *
 * A vote is published only if:
 * - every voter maps to a bioguide ID we have (House: the Clerk's name-id; Senate: lis_member_id),
 * - every position is one we recognize,
 * - nobody appears twice,
 * - the positions add up to the source's own totals (and, for the House, the Clerk's per-party totals),
 * - the parser found no other problem (e.g. a Speaker election's candidate names).
 * Otherwise it is stored as quarantined with the reasons, and the site hides it.
 *
 * Party grouping: party_at_vote is the letter printed on the roll call itself. caucus_at_vote is the
 * party the member caucused with on the vote's date, from congress-legislators party/caucus periods:
 * the period's caucus if it has one, otherwise its party. An independent with no caucus on record
 * stays "I" and is shown as their own group.
 */
import { partyLetter } from "../sources/congress-legislators.js";
import { normalizePosition, voteId, type VotePosition } from "../normalize.js";
import { easternDate } from "../time.js";
import type { ParsedVote, Totals } from "./types.js";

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

export interface BuiltVote {
  id: string;
  parsed: ParsedVote;
  rows: MemberVoteRow[];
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

export function buildVote(parsed: ParsedVote, index: MemberIndex): BuiltVote {
  const id = voteId(parsed.chamber, parsed.congress, parsed.session, parsed.rollNumber);
  const problems = [...parsed.problems];
  const warnings: string[] = [];
  const date = easternDate(parsed.votedAt);
  const rows: MemberVoteRow[] = [];
  const seen = new Set<string>();
  const unmatched: string[] = [];
  const unknownPositions = new Set<string>();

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
    const position = normalizePosition(voter.rawPosition);
    if (!position) {
      unknownPositions.add(voter.rawPosition);
      continue;
    }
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
    rows.push({
      vote_id: id,
      bioguide_id: bioguide,
      position,
      raw_position: voter.rawPosition,
      party_at_vote: party,
      caucus_at_vote: caucus,
      state_at_vote: voter.state,
    });
  }

  if (unmatched.length > 0) problems.push(`no member record for ${unmatched.length} voter(s): ${unmatched.slice(0, 5).join(", ")}`);
  // Candidate names in an election vote are already reported by the parser.
  if (unknownPositions.size > 0 && parsed.problems.length === 0) {
    problems.push(`unrecognized position(s): ${[...unknownPositions].slice(0, 5).join(", ")}`);
  }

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

  return { id, parsed, rows, counted, status: problems.length === 0 ? "published" : "quarantined", problems, warnings };
}

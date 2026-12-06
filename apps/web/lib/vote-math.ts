/**
 * Pure helpers for showing roll calls by party. No data access, so they're easy to test.
 *
 * Grouping rule (decided Dec 1, 2026): a member counts with the caucus recorded for them on the
 * day of the vote (member_votes.caucus_at_vote, from congress-legislators). An independent who
 * caucuses with a party counts with that party and is marked I*; an independent with no caucus
 * on record is shown as their own group, "Independents".
 */

export type Position = "yea" | "nay" | "present" | "not_voting";

export interface Tally {
  yea: number;
  nay: number;
  present: number;
  not_voting: number;
}

export interface PartyTally extends Tally {
  caucus: string;
  /** Members in this group whose own party differs from it (independents counted here). */
  independents: number;
}

/** Order of groups on the page: Democrats, Republicans, then anything else alphabetically. */
const ORDER: Record<string, number> = { D: 0, R: 1, I: 2 };

export function sortGroups<T extends { caucus: string }>(groups: T[]): T[] {
  return [...groups].sort((a, b) => (ORDER[a.caucus] ?? 9) - (ORDER[b.caucus] ?? 9) || a.caucus.localeCompare(b.caucus));
}

export function groupName(caucus: string, plural = true): string {
  const names: Record<string, [string, string]> = {
    D: ["Democrat", "Democrats"],
    R: ["Republican", "Republicans"],
    I: ["Independent", "Independents"],
    L: ["Libertarian", "Libertarians"],
  };
  const n = names[caucus];
  return n ? n[plural ? 1 : 0] : caucus;
}

/** "Democrats (incl. 2 I*)" when independents caucus with the group. */
export function groupLabel(t: PartyTally): string {
  const base = groupName(t.caucus);
  return t.independents > 0 && t.caucus !== "I" ? `${base} (incl. ${t.independents} I*)` : base;
}

/** CSS colour variable for a group. Only the two parties get party colours. */
export function groupColor(caucus: string): string {
  return caucus === "D" ? "var(--d)" : caucus === "R" ? "var(--r)" : "var(--nv)";
}

/** 1 if most of the group voted yea, -1 if most voted nay, 0 if tied or nobody voted either way. */
export function side(t: Tally): 1 | -1 | 0 {
  return t.yea > t.nay ? 1 : t.nay > t.yea ? -1 : 0;
}

export type Alignment = "unity" | "bipartisan" | "none";

/**
 * Party unity vote: most Democrats* and most Republicans took opposite sides.
 * Bipartisan: most of both took the same side. Needs both parties present.
 */
export function alignment(groups: PartyTally[]): Alignment {
  const d = groups.find((g) => g.caucus === "D");
  const r = groups.find((g) => g.caucus === "R");
  if (!d || !r) return "none";
  const sd = side(d);
  const sr = side(r);
  if (sd === 0 || sr === 0) return "none";
  return sd === sr ? "bipartisan" : "unity";
}

/** Did this member vote yea or nay against most of their group? */
export function brokeWithGroup(position: Position, group: Tally | undefined): boolean {
  if (!group || (position !== "yea" && position !== "nay")) return false;
  const s = side(group);
  return s !== 0 && (position === "yea" ? 1 : -1) !== s;
}

export function tallyOf(positions: Position[]): Tally {
  const t: Tally = { yea: 0, nay: 0, present: 0, not_voting: 0 };
  for (const p of positions) t[p] += 1;
  return t;
}

/** Party label shown next to a member: "D-VT", or "I*-VT" for an independent counted with a party. */
export function memberLabel(party: string, caucus: string, state: string): string {
  const shown = party !== caucus && party === "I" ? "I*" : party;
  return `${shown}-${state}`;
}

export const POSITION_LABEL: Record<Position, string> = { yea: "Yea", nay: "Nay", present: "Present", not_voting: "Not voting" };

export const REQUIRED_TEXT: Record<string, string> = {
  "1/2": "Simple majority of those voting",
  "3/5": "Three-fifths of senators sworn (usually 60)",
  "2/3": "Two-thirds of those voting",
};

/** The required majority in words; a House three-fifths vote counts those voting, not members sworn. */
export function requiredText(majority: string, chamber: "house" | "senate"): string {
  if (majority === "3/5" && chamber === "house") return "Three-fifths of those voting";
  return REQUIRED_TEXT[majority] ?? majority;
}

/**
 * Where a vote's pass line falls on its yea–nay bar (0 to 1 from the left), and the yeas it needed.
 * The rule comes from the source: the Senate's majority requirement, or the fraction in the House
 * Clerk's vote type ("2/3 YEA-AND-NAY"). Where the House record gives none it's a simple majority,
 * and `inferred` is true. A three-fifths Senate vote counts every senator on the roll call (60 of
 * 100, as Rule XXII counts senators sworn), the same as the vote tags; elsewhere it's those voting.
 */
export interface PassMark {
  at: number;
  need: number;
  rule: string;
  inferred: boolean;
  label: string;
}

function ruleWords(rule: string, chamber: "house" | "senate"): string {
  if (rule === "1/2") return "a simple majority of those voting";
  if (rule === "2/3") return "two-thirds of those voting";
  if (rule === "3/5") return chamber === "senate" ? "three-fifths of the senators on the roll call" : "three-fifths of those voting";
  return `${rule} of those voting`;
}

/** A published result read as passed (true), failed (false) or unclear (null), with the same words as the vote_tags view. */
export function resultPassed(result: string | null | undefined): boolean | null {
  if (!result) return null;
  if (/\b(veto sustained|reject|fail|defeat|not sustained|not well taken|not agreed|not passed|not guilty|not confirmed|not invoked)/i.test(result)) return false;
  if (/\b(pass|agreed|confirm|sustained|well taken|overridden|guilty|adopted|invoked|ordered)/i.test(result)) return true;
  return null;
}

export type Outcome = "pass" | "fail";

/**
 * Whether a vote's question carried, for the check or X beside it: from its published result, or
 * for a Speaker election whether anyone won. Null when the result doesn't say (no mark is shown).
 * This is the vote's outcome, never a member's own position.
 */
export function voteOutcome(result: string | null | undefined, election?: { won: boolean } | null): Outcome | null {
  if (election) return election.won ? "pass" : "fail";
  const passed = resultPassed(result);
  return passed === null ? null : passed ? "pass" : "fail";
}

/** What else passMark needs to know about the vote: its published result and whether the Vice President broke a tie. */
export interface PassContext {
  result?: string | null;
  tie_breaker?: unknown;
}

export function passMark(
  majority: string | null,
  chamber: "house" | "senate" | null,
  groups: readonly Tally[],
  context: PassContext = {},
): PassMark | null {
  if (!chamber) return null;
  const yea = groups.reduce((n, g) => n + g.yea, 0);
  const nay = groups.reduce((n, g) => n + g.nay, 0);
  const voting = yea + nay;
  if (voting === 0) return null;
  const rule = majority ?? "1/2";
  const m = rule.match(/^(\d+)\/(\d+)$/);
  if (!m || Number(m[2]) === 0) return null;
  const share = Number(m[1]) / Number(m[2]);
  // A Senate tie on a simple-majority question that the Vice President broke.
  const vpTie = chamber === "senate" && rule === "1/2" && yea === nay && context.tie_breaker != null;
  let need: number;
  let at: number;
  if (rule === "1/2") {
    need = Math.floor(voting / 2) + 1;
    // Just past the middle, so a tie (which fails) stops short of the line; a broken tie sits on it.
    at = vpTie ? 0.5 : need / voting;
  } else if (rule === "3/5" && chamber === "senate") {
    const listed = groups.reduce((n, g) => n + g.yea + g.nay + g.present + g.not_voting, 0);
    need = Math.ceil(0.6 * listed);
    at = Math.min(1, need / voting);
  } else {
    need = Math.ceil(share * voting);
    at = share;
  }
  // Where the published result disagrees with the rule (a rare record quirk), the line would mislead, so none is drawn.
  const passed = resultPassed(context.result);
  if (passed !== null && passed !== (vpTie || yea >= need)) return null;
  const inferred = majority === null;
  const yeas = `${need.toLocaleString("en-US")} ${need === 1 ? "yea" : "yeas"}`;
  const label = vpTie
    ? `Needed to pass: ${yeas}, a simple majority of those voting, or a tie broken by the Vice President.`
    : `Needed to pass: ${yeas}, ${ruleWords(rule, chamber)}${inferred ? " (assumed; the House record doesn't name a rule)" : ""}.`;
  return { at, need, rule, inferred, label };
}

/** Senate nomination votes are left out of party statistics unless the reader turns them on. */
export const COUNT_NOMINATIONS_BY_DEFAULT = false;

/**
 * Speaker elections. Members name a candidate instead of voting yea or nay, so an election has
 * no party sides: it's shown as candidate totals with a party breakdown per candidate, and kept
 * out of every party statistic (its choices live in election_votes, not member_votes).
 */
export interface CandidateTotal {
  candidate: string;
  total: number;
}

export interface ElectionChoice {
  candidate: string;
  party_at_vote: string;
  caucus_at_vote: string;
}

export interface CandidateRow {
  candidate: string;
  /** The official total (the Clerk's totals by candidate), or the count of choices when it has none. */
  total: number;
  /** "Present" or "Not Voting": listed with the candidates, but not a name. */
  isAnswer: boolean;
  groups: { caucus: string; n: number; independents: number }[];
}

const ANSWERS = ["present", "not voting"];

/** An election's candidates, most votes first, with "Present" and "Not Voting" last. */
export function candidateRows(choices: ElectionChoice[], official: CandidateTotal[] | null | undefined): CandidateRow[] {
  const totals = new Map<string, number>();
  for (const c of official ?? []) totals.set(c.candidate, c.total);
  for (const c of choices) if (!totals.has(c.candidate)) totals.set(c.candidate, 0);
  const rows = [...totals].map(([candidate, officialTotal]) => {
    const mine = choices.filter((c) => c.candidate === candidate);
    const by = new Map<string, { caucus: string; n: number; independents: number }>();
    for (const c of mine) {
      const g = by.get(c.caucus_at_vote) ?? { caucus: c.caucus_at_vote, n: 0, independents: 0 };
      g.n += 1;
      if (c.party_at_vote !== c.caucus_at_vote) g.independents += 1;
      by.set(c.caucus_at_vote, g);
    }
    const listed = official?.some((o) => o.candidate === candidate);
    return {
      candidate,
      total: listed ? officialTotal : mine.length,
      isAnswer: ANSWERS.includes(candidate.toLowerCase()),
      groups: sortGroups([...by.values()]),
    };
  });
  return rows.sort((a, b) => Number(a.isAnswer) - Number(b.isAnswer) || b.total - a.total || a.candidate.localeCompare(b.candidate));
}

/**
 * Who won, if anyone: the House elects its Speaker by a majority of the votes cast for a person
 * by name (Present and Not Voting don't count). A ballot where nobody has that majority has no
 * winner, and another ballot follows (as in January 2023).
 */
export function electionWinner(rows: CandidateRow[]): CandidateRow | null {
  const named = rows.filter((r) => !r.isAnswer);
  const cast = named.reduce((sum, r) => sum + r.total, 0);
  const top = named[0];
  return top && top.total * 2 > cast ? top : null;
}

/** "Democrats 215 · Republicans 1" for a candidate's row. */
export function breakdownText(row: CandidateRow): string {
  return row.groups.map((g) => `${groupName(g.caucus)}${g.independents && g.caucus !== "I" ? "*" : ""} ${g.n}`).join(" · ");
}

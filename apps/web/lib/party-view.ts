/**
 * Pure helpers for the /parties page: its query string, the share of roll calls of each kind, each
 * party's pooled unity and the members who most often voted against their party. No data access,
 * so they're easy to test. The rows come from the party statistics views
 * (supabase/migrations/20261209000000_party_stats.sql), read by lib/party-stats.ts.
 */
import { congressChoices, pickCongress } from "./congress";
import { COUNT_NOMINATIONS_BY_DEFAULT, groupName, memberLabel, type PartyTally } from "./vote-math";

export type Chamber = "house" | "senate";
export const CHAMBERS: readonly Chamber[] = ["house", "senate"];

/** A row of party_vote_summary: one Congress, chamber and nomination flag. */
export interface SummaryRow {
  congress: number;
  chamber: Chamber;
  nomination: boolean;
  roll_calls: number;
  party_unity_votes: number;
  bipartisan_votes: number;
  neither_votes: number;
}

/** A row of member_unity: one member, chamber, caucus and nomination flag. */
export interface UnityRow {
  chamber: Chamber;
  bioguide_id: string;
  caucus: string;
  nomination: boolean;
  unity_votes: number;
  with_party: number;
  against_party: number;
  present: number;
  not_voting: number;
  /** An independent counted with this caucus (shown with *). */
  independent: boolean;
}

/** The vote_party_sides columns the page reads. */
export interface SidesRow {
  vote_id: string;
  chamber: Chamber;
  roll_number: number;
  voted_at: string;
  nomination: boolean;
  alignment: "party_unity" | "bipartisan" | "neither";
  d_yea: number;
  d_nay: number;
  d_present: number;
  d_not_voting: number;
  r_yea: number;
  r_nay: number;
  r_present: number;
  r_not_voting: number;
  other_yea: number;
  other_nay: number;
  other_present: number;
  other_not_voting: number;
  d_side: "yea" | "nay" | null;
  r_side: "yea" | "nay" | null;
}

/** A row of party_defections: one member's yea or nay against their party's side. */
export interface DefectionRow {
  vote_id: string;
  bioguide_id: string;
  chamber: Chamber;
  voted_at: string;
  nomination: boolean;
  caucus: string;
  party_at_vote: string;
  position: "yea" | "nay";
  party_side: "yea" | "nay";
}

export interface PartiesParams {
  congress: number;
  /** Count Senate nomination votes in the statistics. */
  nominations: boolean;
}


/** The page's Congress and nomination switch from its query string; anything unknown falls back to the defaults. */
export function partiesParams(params: Record<string, string | string[] | undefined>, now: Date = new Date()): PartiesParams {
  // ?nominations=on or off; anything else, or a repeated parameter, means the default.
  const raw = params.nominations;
  const nominations = raw === "on" ? true : raw === "off" ? false : COUNT_NOMINATIONS_BY_DEFAULT;
  return { congress: pickCongress(params.congress, now), nominations };
}

/** The page's address for these settings, leaving out the ones at their defaults. */
export function partiesHref(p: PartiesParams, now: Date = new Date()): string {
  const q = new URLSearchParams();
  if (p.congress !== congressChoices(now)[0]) q.set("congress", String(p.congress));
  if (p.nominations !== COUNT_NOMINATIONS_BY_DEFAULT) q.set("nominations", p.nominations ? "on" : "off");
  const s = q.toString();
  return s ? `/parties?${s}` : "/parties";
}

/** The rows that count under the nomination switch. */
export function counted<T extends { nomination: boolean }>(rows: T[], nominations: boolean): T[] {
  return nominations ? rows : rows.filter((r) => !r.nomination);
}

export interface VoteKinds {
  rollCalls: number;
  partyUnity: number;
  bipartisan: number;
  neither: number;
  /** Nomination votes left out by the switch (0 when they're counted). */
  nominationsLeftOut: number;
}

/** How many of a chamber's roll calls were party unity, bipartisan or neither. */
export function voteKinds(rows: SummaryRow[], chamber: Chamber, nominations: boolean): VoteKinds {
  const mine = rows.filter((r) => r.chamber === chamber);
  const out: VoteKinds = { rollCalls: 0, partyUnity: 0, bipartisan: 0, neither: 0, nominationsLeftOut: 0 };
  for (const r of mine) {
    if (r.nomination && !nominations) {
      out.nominationsLeftOut += r.roll_calls;
      continue;
    }
    out.rollCalls += r.roll_calls;
    out.partyUnity += r.party_unity_votes;
    out.bipartisan += r.bipartisan_votes;
    out.neither += r.neither_votes;
  }
  return out;
}

/**
 * A share as a percentage, whole by default: "69%", or "93.4%" with one digit. A share that isn't
 * zero never shows as 0% or 100% ("<1%", ">99%"), so a rare kind of vote doesn't read as none.
 * Empty when there's nothing to divide.
 */
export function pct(n: number, of: number, digits = 0): string {
  if (!(of > 0) || !(n >= 0) || n > of) return "";
  const step = 10 ** -digits;
  const p = (n / of) * 100;
  const shown = Number(p.toFixed(digits));
  if (p > 0 && shown === 0) return `<${step.toFixed(digits)}%`;
  if (p < 100 && shown === 100) return `>${(100 - step).toFixed(digits)}%`;
  return `${p.toFixed(digits)}%`;
}

/**
 * The member's term in this chamber during this Congress (the latest one that began before the
 * next Congress did), for the state shown beside their name.
 */
export function termIn<T extends { chamber: string; start_date: string }>(terms: T[], chamber: Chamber, congress: number): T | undefined {
  const nextStarts = `${1789 + 2 * congress}-01-03`;
  return terms
    .filter((t) => t.chamber === chamber && t.start_date < nextStarts)
    .sort((a, b) => b.start_date.localeCompare(a.start_date))[0];
}

export interface PartyUnity {
  caucus: "D" | "R";
  /** Members with at least one yea or nay, present or not voting on a party unity vote. */
  members: number;
  withParty: number;
  against: number;
  present: number;
  notVoting: number;
  /** Some of the members are independents counted with the party. */
  independents: boolean;
}

/**
 * Each party's pooled unity in a chamber: all its members' yeas and nays on party unity votes,
 * and how many took the party's side. The same figures as the party_unity_totals view, but read
 * from member_unity so members are counted once when nomination votes are switched on.
 */
export function partyUnity(rows: UnityRow[], chamber: Chamber, nominations: boolean): PartyUnity[] {
  const out: PartyUnity[] = [];
  for (const caucus of ["D", "R"] as const) {
    const mine = counted(rows, nominations).filter((r) => r.chamber === chamber && r.caucus === caucus);
    if (mine.length === 0) continue;
    out.push({
      caucus,
      members: new Set(mine.map((r) => r.bioguide_id)).size,
      withParty: sum(mine, (r) => r.with_party),
      against: sum(mine, (r) => r.against_party),
      present: sum(mine, (r) => r.present),
      notVoting: sum(mine, (r) => r.not_voting),
      independents: mine.some((r) => r.independent),
    });
  }
  return out;
}

/** "Democrats*" when independents count with the party, as on the vote pages. */
export function partyHeading(caucus: string, independents: boolean): string {
  const name = caucus === "D" ? "Democrats" : caucus === "R" ? "Republicans" : caucus;
  return independents ? `${name}*` : name;
}

export interface Defector {
  bioguide_id: string;
  against: number;
  /** Yeas and nays on party unity votes: with the party plus against it. */
  cast: number;
  /** The caucus they cast the most of those votes in. */
  caucus: string;
  /** Caucuses they voted with, most votes first, when they changed caucus during the Congress. */
  caucuses: string[];
  independent: boolean;
}

/**
 * The members of a chamber who most often voted against their party, most votes against first
 * (then the higher share of their yeas and nays, then the id, so the order is stable). A member
 * who changed caucus has their rows added together.
 */
export function topDefectors(rows: UnityRow[], chamber: Chamber, nominations: boolean, limit: number): Defector[] {
  const by = new Map<string, { against: number; cast: number; independent: boolean; byCaucus: Map<string, number> }>();
  for (const r of counted(rows, nominations)) {
    if (r.chamber !== chamber) continue;
    const m = by.get(r.bioguide_id) ?? { against: 0, cast: 0, independent: false, byCaucus: new Map<string, number>() };
    m.against += r.against_party;
    m.cast += r.with_party + r.against_party;
    m.independent ||= r.independent;
    m.byCaucus.set(r.caucus, (m.byCaucus.get(r.caucus) ?? 0) + r.with_party + r.against_party + r.present + r.not_voting);
    by.set(r.bioguide_id, m);
  }
  return [...by]
    .filter(([, m]) => m.against > 0)
    .map(([bioguide_id, m]) => {
      const caucuses = [...m.byCaucus].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c]) => c);
      return { bioguide_id, against: m.against, cast: m.cast, caucus: caucuses[0]!, caucuses, independent: m.independent };
    })
    .sort((a, b) => b.against - a.against || b.against / b.cast - a.against / a.cast || a.bioguide_id.localeCompare(b.bioguide_id))
    .slice(0, limit);
}

/** A roll call's party groups for the tally bar and the "Dem. 210–2" figures. */
export function sidesTallies(s: SidesRow): PartyTally[] {
  const groups: PartyTally[] = [
    { caucus: "D", yea: s.d_yea, nay: s.d_nay, present: s.d_present, not_voting: s.d_not_voting, independents: 0 },
    { caucus: "R", yea: s.r_yea, nay: s.r_nay, present: s.r_present, not_voting: s.r_not_voting, independents: 0 },
    { caucus: "I", yea: s.other_yea, nay: s.other_nay, present: s.other_present, not_voting: s.other_not_voting, independents: 0 },
  ];
  return groups.filter((g) => g.yea + g.nay + g.present + g.not_voting > 0);
}

/** Democrats and Republicans who voted yea or nay against their own party's side on this roll call. */
export function againstCount(s: SidesRow): number {
  const d = s.d_side === "yea" ? s.d_nay : s.d_side === "nay" ? s.d_yea : 0;
  const r = s.r_side === "yea" ? s.r_nay : s.r_side === "nay" ? s.r_yea : 0;
  return d + r;
}

export interface DefectionVote {
  vote_id: string;
  voted_at: string;
  rows: DefectionRow[];
}

/** Votes against the party grouped by roll call, newest first, keeping at most `limit` roll calls. */
export function groupDefections(rows: DefectionRow[], limit: number): DefectionVote[] {
  const out: DefectionVote[] = [];
  const at = new Map<string, DefectionVote>();
  for (const r of [...rows].sort((a, b) => b.voted_at.localeCompare(a.voted_at) || b.vote_id.localeCompare(a.vote_id))) {
    let g = at.get(r.vote_id);
    if (!g) {
      if (out.length >= limit) continue;
      g = { vote_id: r.vote_id, voted_at: r.voted_at, rows: [] };
      at.set(r.vote_id, g);
      out.push(g);
    }
    g.rows.push(r);
  }
  return out;
}

/** "R-KY", "I*-VT" for an independent counted with a party, or just "R" when the state isn't known. */
export function memberTag(party: string, caucus: string, state: string | undefined): string {
  return state ? memberLabel(party, caucus, state) : memberLabel(party, caucus, "").slice(0, -1);
}

/**
 * A term's party as the one-letter code roll calls use. terms.party holds congress-legislators'
 * name for it ("Democrat", "Independent"), which is the member's latest party in that term, so an
 * independent who left a party mid-term reads as "I" (the same mapping as the sync's partyLetter).
 */
export function partyCode(name: string | null | undefined): string {
  const value = (name ?? "").trim();
  const known: Record<string, string> = { Democrat: "D", Democratic: "D", Republican: "R", Independent: "I", Libertarian: "L" };
  return Object.hasOwn(known, value) ? known[value]! : value ? value[0]!.toUpperCase() : "?";
}

/**
 * The party shown beside a member in the list of those who most often voted against their party:
 * their party at the end of their term in this chamber, else (no term found) "I" if they voted as
 * an independent on any of the votes counted (member_unity.independent is true for a row when any
 * vote in it was), else their caucus.
 */
export function leaderParty(term: { party: string } | undefined, d: { independent: boolean; caucus: string }): string {
  if (term) return partyCode(term.party);
  return d.independent ? "I" : d.caucus;
}

/** "Republicans and Democrats" for a member counted with more than one caucus in a Congress. */
export function caucusList(caucuses: string[]): string {
  return caucuses.map((c) => groupName(c)).join(" and ");
}

function sum<T>(rows: T[], f: (r: T) => number): number {
  return rows.reduce((n, r) => n + f(r), 0);
}

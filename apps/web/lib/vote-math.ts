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

/** Senate nomination votes are left out of party statistics unless the reader turns them on. */
export const COUNT_NOMINATIONS_BY_DEFAULT = false;

/**
 * Pure helpers for the member page's "Who they vote with" section, from the member_similarity view
 * (supabase/migrations/20261219050000_member_similarity.sql): for one member, the five members of the
 * same chamber they agreed with most and least often in a Congress, on roll calls where both voted
 * yea or nay. No data access (lib/members.ts reads), so they're easy to test.
 */
import { statsBelongTo, termInCongress, type Chamber, type MemberTerm, type MissedRow } from "./member-stats";
import { memberLabel } from "./vote-math";

/** The fewest shared yea-or-nay votes a pair needs to be compared (the view's own threshold). */
export const MIN_SHARED_VOTES = 50;
/** How many members each list holds at most (the view's own limit). */
export const SIMILAR_SHOWN = 5;

/** A member_similarity row. */
export interface SimilarityRow {
  congress: number;
  chamber: Chamber;
  bioguide_id: string;
  /** True: nomination votes counted; false: left out. */
  nomination: boolean;
  list: "most" | "least";
  rank: number;
  other_bioguide_id: string;
  other_party: string;
  other_caucus: string;
  other_independent: boolean;
  shared_votes: number;
  agreed_votes: number;
  /** How many members this member was compared with (each sharing at least MIN_SHARED_VOTES). */
  compared: number;
}

/** The other member as the lists name them. */
export interface SimilarMember {
  bioguide_id: string;
  full_name: string;
  terms?: readonly Pick<MemberTerm, "chamber" | "state" | "start_date" | "end_date">[] | null;
}

export interface SimilarEntry {
  bioguide_id: string;
  name: string;
  /** "D-NY", "I*-VT" (an independent counted with a party), or the party alone when no state is on record. */
  label: string;
  /** True when the other member is an independent counted with a party, for the footnote. */
  independent: boolean;
  shared: number;
  agreed: number;
  /** agreed / shared. */
  rate: number;
}

export interface SimilarityBlock {
  congress: number;
  chamber: Chamber;
  most: SimilarEntry[];
  least: SimilarEntry[];
  /** Members compared with; 0 when nobody shares enough votes with them yet. */
  compared: number;
}

/**
 * The other member's state in a chamber and Congress: their latest term there that overlaps the
 * Congress, else their latest term in that chamber; null if none is on record (a stub).
 */
export function stateIn(member: SimilarMember | undefined, chamber: Chamber, congress: number): string | null {
  const terms = [...(member?.terms ?? [])].filter((t) => t.chamber === chamber).sort((a, b) => b.start_date.localeCompare(a.start_date));
  return (terms.find((t) => termInCongress(t, congress)) ?? terms[0])?.state ?? null;
}

/** "D-NY", "I*-VT"; the party alone ("D", "I*") with no state on record. */
export function similarLabel(row: Pick<SimilarityRow, "other_party" | "other_caucus">, state: string | null): string {
  const label = memberLabel(row.other_party, row.other_caucus, state ?? "");
  return state ? label : label.replace(/-$/, "");
}

/**
 * The section's blocks, one per Congress and chamber, newest Congress first (the House before the
 * Senate within one), as the statistics blocks are ordered. Only rows for the nomination choice are
 * used. A Congress and chamber the member has missed-vote figures for but no comparisons (too few
 * shared votes so far) gets an empty block, so the page can say why. Congresses the member's record
 * doesn't cover (statsBelongTo) are left out.
 */
export function similarityBlocks(input: {
  rows: readonly SimilarityRow[];
  missed: readonly Pick<MissedRow, "congress" | "chamber">[];
  includeNominations: boolean;
  member: Parameters<typeof statsBelongTo>[0];
  others: ReadonlyMap<string, SimilarMember>;
}): SimilarityBlock[] {
  const { includeNominations, member, others } = input;
  const rows = input.rows.filter((r) => r.nomination === includeNominations);
  const key = (c: number, ch: string) => `${c}|${ch}`;
  const keys = new Map<string, { congress: number; chamber: Chamber }>();
  for (const r of [...rows, ...input.missed]) if (statsBelongTo(member, r.congress)) keys.set(key(r.congress, r.chamber), { congress: r.congress, chamber: r.chamber });
  const entry = (r: SimilarityRow): SimilarEntry => {
    const other = others.get(r.other_bioguide_id);
    return {
      bioguide_id: r.other_bioguide_id,
      name: other?.full_name ?? r.other_bioguide_id,
      label: similarLabel(r, stateIn(other, r.chamber, r.congress)),
      independent: r.other_party !== r.other_caucus && r.other_party === "I",
      shared: r.shared_votes,
      agreed: r.agreed_votes,
      rate: r.shared_votes > 0 ? r.agreed_votes / r.shared_votes : 0,
    };
  };
  return [...keys.values()]
    .sort((a, b) => b.congress - a.congress || a.chamber.localeCompare(b.chamber))
    .map(({ congress, chamber }) => {
      const mine = rows.filter((r) => r.congress === congress && r.chamber === chamber);
      const list = (which: "most" | "least") =>
        mine
          .filter((r) => r.list === which)
          .sort((a, b) => a.rank - b.rank)
          .map(entry);
      return { congress, chamber, most: list("most"), least: list("least"), compared: mine.reduce((n, r) => Math.max(n, r.compared), 0) };
    });
}

/** "Same way on 449 of 460 votes". */
export function agreementText(e: Pick<SimilarEntry, "agreed" | "shared">): string {
  return `Same way on ${e.agreed.toLocaleString("en-US")} of ${e.shared.toLocaleString("en-US")} votes`;
}

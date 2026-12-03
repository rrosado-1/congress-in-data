/**
 * Vote tags: labels that pick out kinds of roll calls (close, party-line, lopsided...). The
 * database computes them (the vote_tags view, supabase/migrations/20261213000000_vote_tags.sql)
 * with margins from vote_tag_settings; these helpers only name, order and explain them, so they're
 * easy to test.
 */

export type VoteTag = "close" | "party_line" | "bipartisan" | "lopsided" | "majority_lost" | "tie_breaker";

export interface VoteTagDef {
  key: VoteTag;
  /** The ?tag= value on /votes. */
  slug: string;
  label: string;
  /** The anchor of its definition on /methodology. */
  anchor: string;
}

/** In the order they're shown. */
export const VOTE_TAGS: readonly VoteTagDef[] = [
  { key: "close", slug: "close", label: "Close", anchor: "tag-close" },
  { key: "party_line", slug: "party-line", label: "Party-line", anchor: "tag-party-line" },
  { key: "bipartisan", slug: "bipartisan", label: "Bipartisan", anchor: "bipartisan" },
  { key: "lopsided", slug: "lopsided", label: "Lopsided", anchor: "tag-lopsided" },
  { key: "majority_lost", slug: "majority-lost", label: "Majority party lost", anchor: "tag-majority-lost" },
  { key: "tie_breaker", slug: "tie-breaker", label: "VP tie-breaker", anchor: "tag-tie-breaker" },
];

export const TAG_SLUGS = VOTE_TAGS.map((t) => t.slug);

export function tagBySlug(slug: unknown): VoteTagDef | null {
  return VOTE_TAGS.find((t) => t.slug === slug) ?? null;
}

/** A row of the vote_tags view. */
export interface VoteTagRow {
  vote_id: string;
  chamber: "house" | "senate";
  passed: boolean | null;
  yeas: number;
  nays: number;
  /** The fewest members switching sides that would have changed the result (null if unknown). */
  switch_to_flip: number | null;
  /** Democrats* and Republicans who voted against their own party's side. */
  crossovers: number;
  close: boolean;
  party_line: boolean;
  bipartisan: boolean;
  lopsided: boolean;
  majority_lost: boolean;
  tie_breaker: boolean;
}

export const VOTE_TAG_COLUMNS =
  "vote_id, chamber, passed, yeas, nays, switch_to_flip, crossovers, close, party_line, bipartisan, lopsided, majority_lost, tie_breaker";

export interface TagSettings {
  close_max_switch_house: number;
  close_max_switch_senate: number;
  lopsided_share: number;
}

/** The migration's defaults, shown when the settings can't be read. */
export const DEFAULT_TAG_SETTINGS: TagSettings = { close_max_switch_house: 10, close_max_switch_senate: 3, lopsided_share: 0.9 };

/** The tags a roll call has, in display order. */
export function tagsOf(row: VoteTagRow | undefined | null): VoteTagDef[] {
  if (!row) return [];
  return VOTE_TAGS.filter((t) => row[t.key] === true);
}

function members(n: number, chamber: VoteTagRow["chamber"]): string {
  const word = chamber === "senate" ? (n === 1 ? "senator" : "senators") : n === 1 ? "member" : "members";
  return `${n} ${word}`;
}

/**
 * Why a close vote is close, in a sentence: "2 senators switching sides would have changed the
 * result, and 8 crossed party lines." Null for a vote that isn't close.
 */
export function closeReason(row: VoteTagRow | undefined | null): string | null {
  if (!row?.close || row.switch_to_flip == null) return null;
  const crossed = `${row.crossovers} crossed party lines`;
  return `${members(row.switch_to_flip, row.chamber)} switching sides would have changed the result, and ${crossed}.`;
}

/** "90%" for 0.9. */
export function percent(share: number): string {
  return `${Math.round(share * 1000) / 10}%`;
}

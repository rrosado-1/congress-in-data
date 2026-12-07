/**
 * What the Votes list's filters say in a few words, for the one-line "Filters" row that stands in
 * for the filter chips on a phone. Kept apart from the page so it's easy to test.
 */

import { ordinal } from "./format";
import { tagBySlug } from "./vote-tags";

export interface VoteFilterState {
  congress: number;
  /** The newest Congress, which the list shows when none is picked. */
  latest: number;
  chamber: "all" | "house" | "senate";
  nominations: "all" | "only" | "hide";
  /** A tag's slug, or "any". */
  tag: string;
}

/** The filters set away from their defaults, in the order the chips show them. The Congress counts only when it isn't the newest. */
export function activeVoteFilters(s: VoteFilterState): string[] {
  const out: string[] = [];
  if (s.congress !== s.latest) out.push(`${ordinal(s.congress)} Congress`);
  if (s.chamber === "house") out.push("House");
  if (s.chamber === "senate") out.push("Senate");
  if (s.nominations === "only") out.push("Nominations only");
  if (s.nominations === "hide") out.push("No nominations");
  const tag = tagBySlug(s.tag);
  if (tag) out.push(tag.label);
  return out;
}

/** True when a chamber, nominations or tag filter is set: what "Clear filters" resets (it keeps the Congress). */
export function hasClearableFilters(s: VoteFilterState): boolean {
  return s.chamber !== "all" || s.nominations !== "all" || tagBySlug(s.tag) !== null;
}

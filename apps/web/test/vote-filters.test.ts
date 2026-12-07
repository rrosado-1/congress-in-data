import { describe, expect, it } from "vitest";
import { activeVoteFilters, hasClearableFilters, type VoteFilterState } from "../lib/vote-filters";

const base: VoteFilterState = { congress: 119, latest: 119, chamber: "all", nominations: "all", tag: "any" };

describe("activeVoteFilters", () => {
  it("is empty with every filter at its default", () => {
    expect(activeVoteFilters(base)).toEqual([]);
    expect(hasClearableFilters(base)).toBe(false);
  });

  it("names each filter that's on, in chip order", () => {
    expect(activeVoteFilters({ ...base, congress: 118, chamber: "senate", nominations: "hide", tag: "majority-lost" })).toEqual([
      "118th Congress",
      "Senate",
      "No nominations",
      "Majority party lost",
    ]);
    expect(activeVoteFilters({ ...base, chamber: "house", nominations: "only" })).toEqual(["House", "Nominations only"]);
  });

  it("ignores a tag slug it doesn't know", () => {
    expect(activeVoteFilters({ ...base, tag: "nope" })).toEqual([]);
    expect(hasClearableFilters({ ...base, tag: "nope" })).toBe(false);
  });

  it("counts an older Congress as on but not as something Clear filters resets", () => {
    expect(activeVoteFilters({ ...base, congress: 118 })).toEqual(["118th Congress"]);
    expect(hasClearableFilters({ ...base, congress: 118 })).toBe(false);
    expect(hasClearableFilters({ ...base, tag: "close" })).toBe(true);
  });
});

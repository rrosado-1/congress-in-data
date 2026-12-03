import { describe, expect, it } from "vitest";
import { closeReason, percent, TAG_SLUGS, tagBySlug, tagsOf, type VoteTagRow } from "../lib/vote-tags";

const row = (over: Partial<VoteTagRow> = {}): VoteTagRow => ({
  vote_id: "s-119-1-1",
  chamber: "senate",
  passed: true,
  yeas: 51,
  nays: 49,
  switch_to_flip: 1,
  crossovers: 4,
  close: false,
  party_line: false,
  bipartisan: false,
  lopsided: false,
  majority_lost: false,
  tie_breaker: false,
  ...over,
});

describe("vote tags", () => {
  it("lists a vote's tags in display order", () => {
    expect(tagsOf(row({ tie_breaker: true, close: true, majority_lost: true })).map((t) => t.label)).toEqual(["Close", "Majority party lost", "VP tie-breaker"]);
    expect(tagsOf(row())).toEqual([]);
    expect(tagsOf(undefined)).toEqual([]);
  });

  it("reads only known ?tag= values", () => {
    expect(tagBySlug("party-line")?.key).toBe("party_line");
    expect(tagBySlug("close")?.key).toBe("close");
    expect(tagBySlug("party_line")).toBeNull();
    expect(tagBySlug(["close"])).toBeNull();
    expect(new Set(TAG_SLUGS).size).toBe(TAG_SLUGS.length);
  });

  it("says why a close vote is close", () => {
    expect(closeReason(row({ close: true, switch_to_flip: 2, crossovers: 8 }))).toBe(
      "2 senators switching sides would have changed the result, and 8 crossed party lines.",
    );
    expect(closeReason(row({ close: true, chamber: "house", switch_to_flip: 1, crossovers: 14 }))).toBe(
      "1 member switching sides would have changed the result, and 14 crossed party lines.",
    );
    expect(closeReason(row({ close: false }))).toBeNull();
    expect(closeReason(row({ close: true, switch_to_flip: null }))).toBeNull();
  });

  it("writes shares as percentages", () => {
    expect(percent(0.9)).toBe("90%");
    expect(percent(0.875)).toBe("87.5%");
  });
});

describe("requiredText", () => {
  it("words a House three-fifths vote as those voting", async () => {
    const { requiredText } = await import("../lib/vote-math");
    expect(requiredText("3/5", "house")).toBe("Three-fifths of those voting");
    expect(requiredText("3/5", "senate")).toBe("Three-fifths of senators sworn (usually 60)");
    expect(requiredText("2/3", "house")).toBe("Two-thirds of those voting");
  });
});

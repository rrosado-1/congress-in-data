import { describe, expect, it } from "vitest";
import { billId, congressStartYear, currentCongress, normalizePosition, sessionYear, voteId } from "../src/normalize.js";

describe("normalizePosition", () => {
  it.each([
    ["Aye", "yea"],
    ["Yea", "yea"],
    ["No", "nay"],
    ["Nay", "nay"],
    ["Present", "present"],
    ["Present, Giving Live Pair", "present"],
    ["Not Voting", "not_voting"],
    ["Guilty", "yea"],
    ["Not Guilty", "nay"],
    ["  not   voting ", "not_voting"],
  ])("%s -> %s", (raw, expected) => {
    expect(normalizePosition(raw)).toBe(expected);
  });

  it("returns null for unknown values so the vote can be quarantined", () => {
    expect(normalizePosition("Abstain")).toBeNull();
  });
});

describe("ids", () => {
  it("builds vote ids", () => {
    expect(voteId("senate", 119, 1, 123)).toBe("s-119-1-123");
    expect(voteId("house", 119, 2, 45)).toBe("h-119-2-45");
  });

  it("builds bill ids from Congress.gov types", () => {
    expect(billId(119, "HR", 1234)).toBe("119-hr-1234");
    expect(billId(118, "SJRES", "7")).toBe("118-sjres-7");
    expect(billId(117, "H.Con.Res.", 3)).toBe("117-hconres-3");
    expect(() => billId(119, "XYZ", 1)).toThrow();
  });
});

describe("congress dates", () => {
  it("knows when each Congress starts", () => {
    expect(congressStartYear(117)).toBe(2021);
    expect(congressStartYear(119)).toBe(2025);
    expect(sessionYear(119, 2)).toBe(2026);
  });

  it("finds the current Congress and session", () => {
    expect(currentCongress(new Date("2026-12-01T12:00:00Z"))).toEqual({ congress: 119, session: 2, year: 2026 });
    expect(currentCongress(new Date("2025-03-01T12:00:00Z"))).toEqual({ congress: 119, session: 1, year: 2025 });
    expect(currentCongress(new Date("2027-01-02T12:00:00Z"))).toEqual({ congress: 119, session: 2, year: 2026 });
    expect(currentCongress(new Date("2027-01-03T12:00:00Z"))).toEqual({ congress: 120, session: 1, year: 2027 });
  });
});

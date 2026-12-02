import { describe, expect, it } from "vitest";
import { congressChoices, currentCongress, pickCongress } from "../lib/congress";

/** Eastern wall time in January 2027 (EST, UTC-5). */
const jan2027 = (day: number, hour = 12) => new Date(Date.UTC(2027, 0, day, hour + 5));

describe("the votes list's Congress", () => {
  it("defaults to the 119th until January 3, 2027, then the 120th", () => {
    expect(currentCongress(new Date("2026-12-30T15:00:00Z"))).toBe(119);
    expect(currentCongress(jan2027(1, 10))).toBe(119);
    expect(currentCongress(jan2027(2, 15))).toBe(119);
    for (const at of [jan2027(3, 9), jan2027(3, 15), jan2027(4), jan2027(5), jan2027(10)]) expect(currentCongress(at)).toBe(120);
    expect(pickCongress(undefined, jan2027(2, 15))).toBe(119);
    expect(pickCongress(undefined, jan2027(3, 15))).toBe(120);
  });

  it("offers the 119th through the current Congress, and ignores anything else", () => {
    expect(congressChoices(new Date("2026-12-30T15:00:00Z"))).toEqual([119]);
    expect(congressChoices(jan2027(3, 15))).toEqual([120, 119]);
    expect(pickCongress("119", jan2027(4))).toBe(119);
    expect(pickCongress("118", jan2027(4))).toBe(120);
    expect(pickCongress("121", jan2027(4))).toBe(120);
    expect(pickCongress("120abc", jan2027(4))).toBe(120);
    expect(pickCongress(["119"], jan2027(4))).toBe(120);
  });
});

import { describe, expect, it } from "vitest";
import { houseRollCallUrl } from "../src/sources/house-clerk.js";
import { senateVoteMenuUrl, senateVoteUrl } from "../src/sources/senate.js";

describe("source URLs", () => {
  it("builds House Clerk roll call URLs", () => {
    expect(houseRollCallUrl(2023, 522)).toBe("https://clerk.house.gov/evs/2023/roll522.xml");
    expect(houseRollCallUrl(2025, 1)).toBe("https://clerk.house.gov/evs/2025/roll001.xml");
  });

  it("builds senate.gov URLs", () => {
    expect(senateVoteMenuUrl(119, 1)).toBe("https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_1.xml");
    expect(senateVoteUrl(119, 1, 1)).toBe(
      "https://www.senate.gov/legislative/LIS/roll_call_votes/vote1191/vote_119_1_00001.xml",
    );
  });
});

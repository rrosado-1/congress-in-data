import { describe, expect, it } from "vitest";
import { alignment, brokeWithGroup, groupLabel, memberLabel, sortGroups, type PartyTally } from "../lib/vote-math";

const t = (caucus: string, yea: number, nay: number, independents = 0): PartyTally => ({ caucus, yea, nay, present: 0, not_voting: 0, independents });

describe("party groups", () => {
  it("orders Democrats, Republicans, then independents", () => {
    expect(sortGroups([t("I", 1, 0), t("R", 1, 0), t("D", 1, 0)]).map((g) => g.caucus)).toEqual(["D", "R", "I"]);
  });
  it("labels independents counted with a party, whichever party", () => {
    expect(groupLabel(t("D", 45, 2, 2))).toBe("Democrats (incl. 2 I*)");
    expect(groupLabel(t("R", 200, 0, 1))).toBe("Republicans (incl. 1 I*)");
    expect(groupLabel(t("I", 1, 0, 0))).toBe("Independents");
    expect(memberLabel("I", "D", "VT")).toBe("I*-VT");
    expect(memberLabel("I", "I", "VT")).toBe("I-VT");
    expect(memberLabel("R", "R", "OH")).toBe("R-OH");
  });
});

describe("alignment", () => {
  it("finds party unity and bipartisan votes", () => {
    expect(alignment([t("D", 2, 45), t("R", 52, 0)])).toBe("unity");
    expect(alignment([t("D", 40, 5), t("R", 50, 2)])).toBe("bipartisan");
    expect(alignment([t("D", 20, 20), t("R", 50, 2)])).toBe("none");
  });
  it("flags members who voted against most of their group", () => {
    expect(brokeWithGroup("yea", t("D", 2, 45))).toBe(true);
    expect(brokeWithGroup("nay", t("D", 2, 45))).toBe(false);
    expect(brokeWithGroup("not_voting", t("D", 2, 45))).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { alignment, breakdownText, brokeWithGroup, candidateRows, electionWinner, groupLabel, memberLabel, passMark, resultPassed, sortGroups, voteOutcome, type PartyTally } from "../lib/vote-math";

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

describe("Speaker elections", () => {
  const choice = (candidate: string, caucus: string, party = caucus) => ({ candidate, caucus_at_vote: caucus, party_at_vote: party });
  const choices = [
    ...Array.from({ length: 3 }, () => choice("Johnson (LA)", "R")),
    choice("Jeffries", "D"),
    choice("Jeffries", "D"),
    choice("Jeffries", "D", "I"),
    choice("Massie", "R"),
    choice("Present", "R"),
    choice("Not Voting", "D"),
  ];
  const official = [
    { candidate: "Jeffries", total: 3 },
    { candidate: "Johnson (LA)", total: 3 },
    { candidate: "Massie", total: 1 },
    { candidate: "Present", total: 1 },
    { candidate: "Not Voting", total: 1 },
  ];

  it("lists candidates by total, with Present and Not Voting last, and a party breakdown for each", () => {
    const rows = candidateRows(choices, official);
    expect(rows.map((r) => [r.candidate, r.total, r.isAnswer])).toEqual([
      ["Jeffries", 3, false],
      ["Johnson (LA)", 3, false],
      ["Massie", 1, false],
      ["Not Voting", 1, true],
      ["Present", 1, true],
    ]);
    expect(rows[0]!.groups).toEqual([{ caucus: "D", n: 3, independents: 1 }]);
    expect(breakdownText(rows[0]!)).toBe("Democrats* 3");
    expect(breakdownText(rows[2]!)).toBe("Republicans 1");
  });

  it("uses the official total, and still lists a choice the official totals leave out", () => {
    const rows = candidateRows([...choices, choice("Write-in", "R")], [{ candidate: "Johnson (LA)", total: 4 }]);
    expect(rows.find((r) => r.candidate === "Johnson (LA)")!.total).toBe(4);
    expect(rows.find((r) => r.candidate === "Write-in")!.total).toBe(1);
    expect(candidateRows(choices, null).find((r) => r.candidate === "Jeffries")!.total).toBe(3);
  });

  it("names a winner only with a majority of the votes cast for a person", () => {
    const won = [{ candidate: "Johnson (LA)", total: 218 }, { candidate: "Jeffries", total: 215 }, { candidate: "Emmer", total: 1 }, { candidate: "Present", total: 1 }];
    expect(electionWinner(candidateRows([], won))?.candidate).toBe("Johnson (LA)");
    // A ballot split several ways: the leader has 212 of 434, short of a majority.
    const noWinner = [{ candidate: "Jeffries", total: 212 }, { candidate: "McCarthy", total: 203 }, { candidate: "Biggs", total: 10 }, { candidate: "Jordan", total: 6 }, { candidate: "Banks", total: 3 }];
    expect(electionWinner(candidateRows([], noWinner))).toBeNull();
    // Present doesn't count toward the votes cast: 216 of 431 named is a majority.
    expect(electionWinner(candidateRows([], [{ candidate: "A", total: 216 }, { candidate: "B", total: 215 }, { candidate: "Present", total: 3 }]))?.candidate).toBe("A");
    expect(electionWinner(candidateRows([], [{ candidate: "A", total: 1 }, { candidate: "B", total: 1 }]))).toBeNull();
  });
});

describe("pass line", () => {
  const g = (caucus: string, yea: number, nay: number, present = 0, not_voting = 0): PartyTally => ({ caucus, yea, nay, present, not_voting, independents: 0 });
  it("puts a simple majority just past the middle, so a tie falls short", () => {
    const m = passMark("1/2", "senate", [g("D", 47, 0), g("R", 2, 50)]);
    expect(m?.at).toBeCloseTo(50 / 99);
    expect(m?.need).toBe(50);
    expect(m?.inferred).toBe(false);
    const tie = passMark("1/2", "senate", [g("D", 47, 3), g("R", 3, 47)]);
    expect(tie?.need).toBe(51);
    expect(tie!.at).toBeGreaterThan(0.5);
  });
  it("lets a tie the Vice President broke reach the line, and says so", () => {
    const m = passMark("1/2", "senate", [g("D", 0, 47), g("R", 50, 3)], { result: "Nomination Confirmed", tie_breaker: { by_whom: "Vice President", vote: "Yea" } });
    expect(m?.at).toBe(0.5);
    expect(m?.label).toContain("tie broken by the Vice President");
  });
  it("draws no line where the published result disagrees with the stated rule", () => {
    // s-119-1-334: marked three-fifths, yet "Motion Agreed to" at 51-48.
    expect(passMark("3/5", "senate", [g("D", 0, 47), g("R", 51, 1, 0, 1)], { result: "Motion Agreed to" })).toBeNull();
    // Agreeing results keep the line.
    expect(passMark("3/5", "senate", [g("D", 4, 43), g("R", 53, 0)], { result: "Cloture on the Motion to Proceed Rejected" })?.need).toBe(60);
    expect(passMark("2/3", "house", [g("D", 207, 0), g("R", 203, 0)], { result: "Passed" })?.need).toBe(274);
  });
  it("puts Senate cloture at 60 of the senators listed, not of those voting", () => {
    // Senate 254: cloture rejected 57-43, every senator voting.
    const full = passMark("3/5", "senate", [g("D", 4, 43), g("R", 53, 0)]);
    expect(full?.need).toBe(60);
    expect(full?.at).toBeCloseTo(0.6);
    // With absences the line moves right: 60 of 100 needed, 90 voting.
    const absent = passMark("3/5", "senate", [g("D", 3, 37, 0, 5), g("R", 50, 0, 0, 5)]);
    expect(absent?.need).toBe(60);
    expect(absent?.at).toBeCloseTo(60 / 90);
    // Fewer yeas and nays together than the 60 needed: the line sits at the end.
    expect(passMark("3/5", "senate", [g("D", 0, 1, 0, 46), g("R", 58, 0, 0, 0)])?.at).toBe(1);
  });
  it("counts House three-fifths and two-thirds among those voting", () => {
    expect(passMark("3/5", "house", [g("D", 100, 100), g("R", 100, 0)])?.need).toBe(180);
    const s = passMark("2/3", "house", [g("D", 200, 10), g("R", 80, 130)]);
    expect(s?.at).toBeCloseTo(2 / 3);
    expect(s?.need).toBe(280);
  });
  it("assumes a simple majority where the House record names no rule, and says so", () => {
    const m = passMark(null, "house", [g("D", 210, 0), g("R", 4, 208)]);
    expect(m?.rule).toBe("1/2");
    expect(m?.inferred).toBe(true);
    expect(m?.need).toBe(212);
    expect(m?.label).toContain("assumed");
  });
  it("reads published results the way the vote tags do", () => {
    expect(resultPassed("Cloture on the Motion to Proceed Rejected")).toBe(false);
    expect(resultPassed("Veto Sustained")).toBe(false);
    expect(resultPassed("Point of Order Not Well Taken")).toBe(false);
    expect(resultPassed("Nomination Confirmed")).toBe(true);
    expect(resultPassed("Passed")).toBe(true);
    expect(resultPassed("Quorum present")).toBeNull();
    expect(resultPassed(null)).toBeNull();
  });
  it("has no line for a vote with no yeas or nays", () => {
    expect(passMark(null, "house", [g("D", 0, 0, 200), g("R", 0, 0, 210)])).toBeNull();
    expect(passMark("1/2", null, [g("D", 1, 0)])).toBeNull();
  });
});

describe("vote outcome mark", () => {
  // Every result wording in the database on Dec 6, 2026, with the mark it should get.
  const cases: [string, "pass" | "fail"][] = [
    ["Passed", "pass"],
    ["Failed", "fail"],
    ["Agreed to", "pass"],
    ["Cloture Motion Agreed to", "pass"],
    ["Nomination Confirmed", "pass"],
    ["Amendment Rejected", "fail"],
    ["Motion Rejected", "fail"],
    ["Motion to Proceed Agreed to", "pass"],
    ["Cloture on the Motion to Proceed Rejected", "fail"],
    ["Joint Resolution Passed", "pass"],
    ["Motion to Proceed Rejected", "fail"],
    ["Motion to Discharge Rejected", "fail"],
    ["Amendment Agreed to", "pass"],
    ["Bill Passed", "pass"],
    ["Motion to Table Agreed to", "pass"],
    ["Cloture on the Motion to Proceed Agreed to", "pass"],
    ["Cloture Motion Rejected", "fail"],
    ["Motion to Recommit Rejected", "fail"],
    ["Resolution Agreed to", "pass"],
    ["Motion Agreed to", "pass"],
    ["Joint Resolution Defeated", "fail"],
    ["Motion to Table Failed", "fail"],
    ["Concurrent Resolution Agreed to", "pass"],
    ["Bill Defeated", "fail"],
    ["Motion to Discharge Agreed to", "pass"],
    ["Decision of Chair Not Sustained", "fail"],
    ["Decision of Chair Sustained", "pass"],
    ["Point of Order Well Taken", "pass"],
    ["Motion to Reconsider Agreed to", "pass"],
    ["Point of Order Sustained", "pass"],
    ["Concurrent Resolution Rejected", "fail"],
    ["Motion to Adjourn Rejected", "fail"],
    ["Veto Sustained", "fail"],
    ["Veto Overridden", "pass"],
  ];
  it.each(cases)("%s -> %s", (result, outcome) => {
    expect(voteOutcome(result)).toBe(outcome);
  });
  it("shows no mark when the result doesn't say", () => {
    expect(voteOutcome(null)).toBeNull();
    expect(voteOutcome("Johnson (LA)")).toBeNull();
  });
  it("marks a Speaker election by whether anyone won, whatever its result text", () => {
    expect(voteOutcome("Johnson (LA)", { won: true })).toBe("pass");
    expect(voteOutcome(null, { won: false })).toBe("fail");
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { houseLegisNumToBillId, parseHouseRollCall } from "../src/sources/house-clerk.js";
import { parseSenateDate, parseSenateVote, parseSenateVoteMenu } from "../src/sources/senate.js";
import { buildMemberData, type Legislator } from "../src/sources/congress-legislators.js";
import { indexFromData } from "../src/members.js";
import { buildVote, periodOn, type MemberIndex } from "../src/votes/build.js";
import { compareHouseElection, compareHouseVote } from "../src/votes/crosscheck.js";
import { easternToUtc } from "../src/time.js";
import type { ParsedVote } from "../src/votes/types.js";

const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8");
const house = (name: string) => parseHouseRollCall(fixture(`house-clerk/${name}`), `https://clerk.house.gov/evs/x/${name}`)!;
const senate = (name: string) => parseSenateVote(fixture(`senate/${name}`), `https://www.senate.gov/x/${name}`)!;

/** Index where every voter in the given votes is a known member, with simple party periods. */
function indexFor(votes: ParsedVote[], overrides: Record<string, { party: string; caucus?: string }[]> = {}): MemberIndex {
  const periods = new Map<string, { start: string; end: string | null; party: string; caucus: string | null }[]>();
  const byLis = new Map<string, string>();
  const names: Record<string, string> = { D: "Democrat", R: "Republican", I: "Independent" };
  for (const v of votes) {
    for (const voter of v.voters) {
      const bioguide = v.chamber === "house" ? voter.sourceId : `B${voter.sourceId}`;
      if (v.chamber === "senate") byLis.set(voter.sourceId, bioguide);
      const custom = overrides[bioguide];
      periods.set(
        bioguide,
        custom
          ? custom.map((c) => ({ start: "2025-01-03", end: "2027-01-03", party: c.party, caucus: c.caucus ?? null }))
          : [{ start: "2025-01-03", end: "2027-01-03", party: names[voter.party] ?? voter.party, caucus: null }],
      );
    }
  }
  return { periods, byLis };
}

describe("time", () => {
  it("converts Eastern wall time to UTC across DST", () => {
    expect(easternToUtc(2025, 1, 16, 11, 0).toISOString()).toBe("2025-01-16T16:00:00.000Z");
    expect(easternToUtc(2025, 7, 1, 12, 0).toISOString()).toBe("2025-07-01T16:00:00.000Z");
    expect(parseSenateDate("January 9, 2025,  02:54 PM").toISOString()).toBe("2025-01-09T19:54:00.000Z");
  });
});

describe("House Clerk parser", () => {
  it("parses a passage vote", () => {
    const v = house("2025-roll017.xml");
    expect(v).toMatchObject({ chamber: "house", congress: 119, session: 1, rollNumber: 17, question: "On Passage", result: "Passed", billId: "119-hr-30" });
    expect(v.title).toBe("Preventing Violence Against Women by Illegal Aliens Act");
    expect(v.votedAt.toISOString()).toBe("2025-01-16T16:00:00.000Z");
    expect(v.totals).toEqual({ yea: 274, nay: 145, present: 0, not_voting: 15 });
    expect(v.totalsByParty?.Republican).toEqual({ yea: 213, nay: 0, present: 0, not_voting: 6 });
    expect(v.voters).toHaveLength(434);
    expect(v.voters[0]).toEqual({ sourceId: "A000370", name: "Adams", party: "D", state: "NC", rawPosition: "Nay" });
    expect(v.problems).toEqual([]);
  });

  it("returns null for a roll number that doesn't exist (HTTP 200 error body)", () => {
    expect(parseHouseRollCall(fixture("house-clerk/missing.xml"), "x")).toBeNull();
  });

  it("parses the Speaker election as an election: candidate totals, choices as written", () => {
    const v = house("2025-roll002.xml");
    expect(v.problems).toEqual([]);
    expect(v.question).toBe("Election of the Speaker");
    expect(v.result).toBe("Johnson (LA)");
    expect(v.candidateTotals).toEqual([
      { candidate: "Johnson (LA)", total: 218 },
      { candidate: "Jeffries", total: 215 },
      { candidate: "Emmer", total: 1 },
      { candidate: "Present", total: 0 },
      { candidate: "Not Voting", total: 0 },
    ]);
    expect(v.totals).toEqual({ yea: 0, nay: 0, present: 0, not_voting: 0 });
    expect(v.voters[0]).toMatchObject({ sourceId: "A000370", rawPosition: "Jeffries" });
    expect(house("2025-roll017.xml").candidateTotals).toBeNull();
  });

  it("maps legislation numbers to bill IDs", () => {
    expect(houseLegisNumToBillId(119, "H R 30")).toBe("119-hr-30");
    expect(houseLegisNumToBillId(119, "H RES 5")).toBe("119-hres-5");
    expect(houseLegisNumToBillId(119, "H J RES 7")).toBe("119-hjres-7");
    expect(houseLegisNumToBillId(119, "H CON RES 14")).toBe("119-hconres-14");
    expect(houseLegisNumToBillId(119, "S 5")).toBe("119-s-5");
    expect(houseLegisNumToBillId(119, "S J RES 3")).toBe("119-sjres-3");
    expect(houseLegisNumToBillId(119, "QUORUM")).toBeNull();
  });
});

describe("Senate parser", () => {
  it("parses a cloture vote and keeps vote_title as the title", () => {
    const v = senate("vote_119_1_00001.xml");
    expect(v).toMatchObject({ chamber: "senate", congress: 119, session: 1, rollNumber: 1, billId: "119-s-5", majorityRequired: "3/5", nominationRef: null, tieBreaker: null });
    expect(v.title).toBe("Motion to Invoke Cloture: Motion to Proceed to S. 5");
    expect(v.totals).toEqual({ yea: 84, nay: 9, present: 0, not_voting: 6 });
    expect(v.voters).toHaveLength(99);
    expect(v.voters[0]).toMatchObject({ sourceId: "S428", party: "D", state: "MD", rawPosition: "Yea" });
  });

  it("parses a nomination decided by the Vice President", () => {
    const v = senate("vote_119_1_00015.xml");
    expect(v.nominationRef).toBe("PN11-7");
    expect(v.tieBreaker).toEqual({ by_whom: "Vice President of the United States", vote: "Yea" });
    expect(v.totals).toEqual({ yea: 50, nay: 50, present: 0, not_voting: 0 });
    expect(buildVote(v, indexFor([v])).status).toBe("published");
  });

  it("collects every nomination of an en bloc vote", () => {
    const v = senate("vote_119_1_00655.xml");
    expect(v.nominationRef?.split(", ").length).toBeGreaterThan(90);
    expect(v.extra.en_bloc_count).toBeDefined();
    expect(v.billId).toBeNull();
  });

  it("treats the en bloc authorizing resolution as an S.Res., not a nomination", () => {
    const v = senate("vote_119_2_00114.xml");
    expect(v.billId).toBe("119-sres-690");
    expect(v.nominationRef).toBeNull();
  });

  it("returns null for an HTML page served for a missing vote", () => {
    expect(parseSenateVote(fixture("senate/missing.html"), "x")).toBeNull();
  });

  it("parses the vote menu", () => {
    const menu = parseSenateVoteMenu(fixture("senate/vote_menu_119_2.xml"))!;
    expect(menu.congress).toBe(119);
    expect(menu.session).toBe(2);
    expect(menu.votes.length).toBeGreaterThan(200);
    expect(menu.votes.every((v) => /^2026-\d\d-\d\d$/.test(v.isoDate))).toBe(true);
  });
});

describe("buildVote", () => {
  it("publishes a vote whose positions add up, by party too", () => {
    const v = house("2025-roll017.xml");
    const built = buildVote(v, indexFor([v]));
    expect(built.problems).toEqual([]);
    expect(built.status).toBe("published");
    expect(built.rows).toHaveLength(434);
    expect(built.id).toBe("h-119-1-17");
  });

  it("quarantines a vote with an unknown voter", () => {
    const v = house("2025-roll017.xml");
    const index = indexFor([v]);
    index.periods.delete("A000370");
    const built = buildVote(v, index);
    expect(built.status).toBe("quarantined");
    expect(built.problems[0]).toMatch(/no member record for 1 voter/);
  });

  it("quarantines when totals don't match", () => {
    const v = house("2025-roll017.xml");
    v.voters[0]!.rawPosition = "Yea"; // Adams voted Nay
    expect(buildVote(v, indexFor([v])).problems.join()).toMatch(/don't match/);
  });

  it("maps Senate voters through lis_member_id", () => {
    const v = senate("vote_119_1_00001.xml");
    const built = buildVote(v, indexFor([v]));
    expect(built.rows[0]!.bioguide_id).toBe("BS428");
    expect(built.status).toBe("published");
  });

  it("counts an independent with the party congress-legislators says they caucus with", () => {
    const v = house("2026-roll100.xml");
    const kiley = indexFor([v], { K000401: [{ party: "Independent", caucus: "Republican" }] });
    const row = buildVote(v, kiley).rows.find((r) => r.bioguide_id === "K000401")!;
    expect(row.party_at_vote).toBe("I");
    expect(row.caucus_at_vote).toBe("R");
  });

  it("keeps an independent with no caucus on record as their own group", () => {
    const v = house("2026-roll100.xml");
    const index = indexFor([v], { K000401: [{ party: "Independent" }] });
    expect(buildVote(v, index).rows.find((r) => r.bioguide_id === "K000401")!.caucus_at_vote).toBe("I");
  });

  it("uses the party period that covers the vote date", () => {
    const periods = [
      { start: "2019-01-03", end: "2024-05-31", party: "Democrat", caucus: null },
      { start: "2024-05-31", end: "2025-01-03", party: "Independent", caucus: "Democrat" },
    ];
    expect(periodOn(periods, "2024-05-31")!.party).toBe("Independent");
    expect(periodOn(periods, "2024-05-30")!.party).toBe("Democrat");
    expect(periodOn(periods, "2025-02-01")).toBeNull();
  });
});

describe("Speaker elections", () => {
  const v = house("2025-roll002.xml");

  it("publishes an election whose choices add up to the candidate totals, with no member_votes rows", () => {
    const built = buildVote(v, indexFor([v]));
    expect(built).toMatchObject({ id: "h-119-1-2", kind: "election", status: "published", problems: [] });
    expect(built.rows).toEqual([]); // party statistics never see it
    expect(built.electionRows).toHaveLength(434);
    expect(built.electionRows[0]).toEqual({ vote_id: "h-119-1-2", bioguide_id: "A000370", candidate: "Jeffries", party_at_vote: "D", caucus_at_vote: "D", state_at_vote: "NC" });
    const byCandidate = new Map<string, number>();
    for (const r of built.electionRows) byCandidate.set(r.candidate, (byCandidate.get(r.candidate) ?? 0) + 1);
    expect(Object.fromEntries(byCandidate)).toEqual({ "Johnson (LA)": 218, Jeffries: 215, Emmer: 1 });
    expect(built.counted).toEqual({ yea: 0, nay: 0, present: 0, not_voting: 0 });
  });

  it("quarantines an election whose choices don't match the totals", () => {
    const changed = { ...v, voters: v.voters.map((x, i) => (i === 0 ? { ...x, rawPosition: "Johnson (LA)" } : x)) };
    const built = buildVote(changed, indexFor([v]));
    expect(built.status).toBe("quarantined");
    expect(built.problems[0]).toMatch(/Johnson \(LA\): 219 member choice\(s\) vs official total 218/);
  });

  it("quarantines an election with a voter congress-legislators doesn't list yet", () => {
    const index = indexFor([v]);
    index.periods.delete("A000370");
    const built = buildVote(v, index);
    expect(built.status).toBe("quarantined");
    expect(built.problems[0]).toMatch(/^no member record for 1 voter\(s\): Adams \(A000370\)/);
  });

  it("counts Present and Not Voting from the candidate lines", () => {
    const withPresent = {
      ...v,
      voters: v.voters.map((x, i) => (i === 0 ? { ...x, rawPosition: "Present" } : x)),
      candidateTotals: v.candidateTotals!.map((c) => (c.candidate === "Jeffries" ? { ...c, total: 214 } : c.candidate === "Present" ? { ...c, total: 1 } : c)),
    };
    const built = buildVote(withPresent, indexFor([v]));
    expect(built.status).toBe("published");
    expect(built.counted).toEqual({ yea: 0, nay: 0, present: 1, not_voting: 0 });
  });

  it("matches Congress.gov's candidate totals, which leave out Present and Not Voting", () => {
    const item = JSON.parse(fixture("congress-gov/house-vote-119-1-2.json"));
    const choices = buildVote(v, indexFor([v])).electionRows.map((r) => r.candidate);
    expect(compareHouseElection(choices, item)).toEqual([]);
    expect(compareHouseElection([...choices.slice(1), "Johnson (LA)"], item)).toEqual([
      "Jeffries: 214 member choice(s) vs official total 215",
      "Johnson (LA): 219 member choice(s) vs official total 218",
    ]);
    expect(compareHouseElection([...choices, "Present"], item)).toEqual([]);
    expect(compareHouseElection(choices, { houseRollCallVote: { votePartyTotal: [] } })).toEqual(["Congress.gov lists no candidate totals"]);
  });
});

describe("congress-legislators", () => {
  const people: Legislator[] = [
    {
      id: { bioguide: "K000401" },
      name: { first: "Kevin", last: "Kiley", official_full: "Kevin Kiley" },
      terms: [
        {
          type: "rep", start: "2025-01-03", end: "2027-01-03", state: "CA", district: 3, party: "Independent", caucus: "Republican",
          party_affiliations: [
            { start: "2025-01-03", end: "2026-03-08", party: "Republican" },
            { start: "2026-03-09", end: "2027-01-03", party: "Independent", caucus: "Republican" },
          ],
        },
      ],
    },
    { id: { bioguide: "S000033", lis: "S313" }, name: { first: "Bernard", last: "Sanders", nickname: "Bernie" }, terms: [{ type: "sen", start: "2025-01-03", end: "2031-01-03", state: "VT", class: 1, party: "Independent", caucus: "Democrat" }] },
    { id: { bioguide: "X000001" }, name: { first: "Old", last: "Timer" }, terms: [{ type: "rep", start: "2001-01-03", end: "2003-01-03", state: "OH", district: 1, party: "Democrat" }] },
  ];

  it("keeps recent members and their dated party/caucus periods", () => {
    const data = buildMemberData(people);
    expect(data.members.map((m) => m.bioguide_id)).toEqual(["K000401", "S000033"]);
    expect(data.periods.filter((p) => p.bioguide_id === "K000401")).toHaveLength(2);
    const index = indexFromData(data);
    expect(index.byLis.get("S313")).toBe("S000033");
    expect(periodOn(index.periods.get("S000033"), "2025-06-01")).toMatchObject({ party: "Independent", caucus: "Democrat" });
  });
});

describe("Congress.gov cross-check", () => {
  const item = JSON.parse(fixture("congress-gov/house-vote-119-1-17.json"));
  const members = JSON.parse(fixture("congress-gov/house-vote-119-1-17-members.json"));
  const stored = () => {
    const v = house("2025-roll017.xml");
    return buildVote(v, indexFor([v])).rows.map((r) => ({ bioguide_id: r.bioguide_id, position: r.position, party_at_vote: r.party_at_vote }));
  };

  it("matches the Clerk's copy of roll 17", () => {
    expect(compareHouseVote(stored(), item, members)).toEqual([]);
  });

  it("reports a changed position", () => {
    const rows = stored();
    rows[0]!.position = rows[0]!.position === "yea" ? "nay" : "yea";
    const diffs = compareHouseVote(rows, item, members);
    expect(diffs.some((d) => d.includes("member position"))).toBe(true);
    expect(diffs.some((d) => d.includes("totals"))).toBe(true);
  });
});

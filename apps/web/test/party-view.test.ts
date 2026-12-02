import { describe, expect, it } from "vitest";
import { DEFECTION_SCAN, latestDefections, NAMES_PER_VOTE, readAll, statsNotReady } from "../lib/party-stats";
import {
  againstCount,
  caucusList,
  counted,
  leaderParty,
  memberTag,
  partyCode,
  partiesHref,
  partiesParams,
  partyHeading,
  partyUnity,
  pct,
  sidesTallies,
  termIn,
  topDefectors,
  voteKinds,
  type DefectionRow,
  type SidesRow,
  type SummaryRow,
  type UnityRow,
} from "../lib/party-view";
import { COUNT_NOMINATIONS_BY_DEFAULT } from "../lib/vote-math";

const DEC_2026 = new Date("2026-12-02T15:00:00Z");
const FEB_2027 = new Date("2027-02-01T15:00:00Z");

describe("partiesParams", () => {
  it("defaults to the current Congress and the nominations constant", () => {
    expect(partiesParams({}, DEC_2026)).toEqual({ congress: 119, nominations: COUNT_NOMINATIONS_BY_DEFAULT });
    expect(COUNT_NOMINATIONS_BY_DEFAULT).toBe(false);
  });

  it("reads on and off", () => {
    expect(partiesParams({ nominations: "on" }, DEC_2026).nominations).toBe(true);
    expect(partiesParams({ nominations: "off" }, DEC_2026).nominations).toBe(false);
  });

  it("falls back to the defaults for anything else, without throwing", () => {
    for (const nominations of ["", "ON", "true", "1", "constructor", "__proto__", "toString", ["on", "off"], undefined]) {
      expect(partiesParams({ nominations }, DEC_2026).nominations).toBe(COUNT_NOMINATIONS_BY_DEFAULT);
    }
    for (const congress of ["118", "120", "abc", "119.5", "-1", "1e3", "", ["119", "119"], "0119"]) {
      expect(partiesParams({ congress }, DEC_2026).congress).toBe(119);
    }
  });

  it("offers an earlier Congress once a new one starts", () => {
    expect(partiesParams({}, FEB_2027).congress).toBe(120);
    expect(partiesParams({ congress: "119" }, FEB_2027).congress).toBe(119);
  });
});

describe("partiesHref", () => {
  it("leaves out the defaults", () => {
    expect(partiesHref({ congress: 119, nominations: false }, DEC_2026)).toBe("/parties");
    expect(partiesHref({ congress: 119, nominations: true }, DEC_2026)).toBe("/parties?nominations=on");
    expect(partiesHref({ congress: 119, nominations: true }, FEB_2027)).toBe("/parties?congress=119&nominations=on");
    expect(partiesHref({ congress: 120, nominations: false }, FEB_2027)).toBe("/parties");
  });

  it("round-trips through partiesParams", () => {
    for (const p of [
      { congress: 119, nominations: true },
      { congress: 119, nominations: false },
      { congress: 120, nominations: true },
    ]) {
      const q = Object.fromEntries(new URLSearchParams(partiesHref(p, FEB_2027).split("?")[1] ?? ""));
      expect(partiesParams(q, FEB_2027)).toEqual(p);
    }
  });
});

const summary: SummaryRow[] = [
  { congress: 119, chamber: "house", nomination: false, roll_calls: 694, party_unity_votes: 480, bipartisan_votes: 212, neither_votes: 2 },
  { congress: 119, chamber: "senate", nomination: false, roll_calls: 465, party_unity_votes: 404, bipartisan_votes: 61, neither_votes: 0 },
  { congress: 119, chamber: "senate", nomination: true, roll_calls: 476, party_unity_votes: 462, bipartisan_votes: 13, neither_votes: 1 },
];

describe("voteKinds", () => {
  it("counts a chamber's roll calls, leaving nominations out unless switched on", () => {
    expect(voteKinds(summary, "house", false)).toEqual({ rollCalls: 694, partyUnity: 480, bipartisan: 212, neither: 2, nominationsLeftOut: 0 });
    expect(voteKinds(summary, "senate", false)).toEqual({ rollCalls: 465, partyUnity: 404, bipartisan: 61, neither: 0, nominationsLeftOut: 476 });
    expect(voteKinds(summary, "senate", true)).toEqual({ rollCalls: 941, partyUnity: 866, bipartisan: 74, neither: 1, nominationsLeftOut: 0 });
  });

  it("is all zero for a chamber with no rows", () => {
    expect(voteKinds([], "house", true)).toEqual({ rollCalls: 0, partyUnity: 0, bipartisan: 0, neither: 0, nominationsLeftOut: 0 });
  });
});

describe("pct", () => {
  it("rounds to whole percentages", () => {
    expect(pct(480, 694)).toBe("69%");
    expect(pct(212, 694)).toBe("31%");
    expect(pct(0, 694)).toBe("0%");
    expect(pct(694, 694)).toBe("100%");
  });

  it("never shows a share that isn't zero as 0% or 100%", () => {
    expect(pct(2, 694)).toBe("<1%");
    expect(pct(692, 694)).toBe(">99%");
    expect(pct(1, 2000, 1)).toBe("0.1%");
    expect(pct(1, 20000, 1)).toBe("<0.1%");
    expect(pct(19999, 20000, 1)).toBe(">99.9%");
    expect(pct(9340, 10000, 1)).toBe("93.4%");
  });

  it("is empty when there's nothing to divide", () => {
    expect(pct(0, 0)).toBe("");
    expect(pct(3, 0)).toBe("");
    expect(pct(Number.NaN, 4)).toBe("");
    expect(pct(5, 4)).toBe("");
  });
});

const u = (over: Partial<UnityRow> & Pick<UnityRow, "bioguide_id" | "caucus">): UnityRow => ({
  chamber: "senate",
  nomination: false,
  unity_votes: 0,
  with_party: 0,
  against_party: 0,
  present: 0,
  not_voting: 0,
  independent: false,
  ...over,
});

const unity: UnityRow[] = [
  u({ bioguide_id: "D1", caucus: "D", with_party: 90, against_party: 10, not_voting: 5 }),
  u({ bioguide_id: "D1", caucus: "D", nomination: true, with_party: 50, against_party: 0 }),
  u({ bioguide_id: "S1", caucus: "D", with_party: 95, against_party: 5, independent: true }),
  u({ bioguide_id: "R1", caucus: "R", with_party: 80, against_party: 20, present: 1 }),
  u({ bioguide_id: "R2", caucus: "R", nomination: true, with_party: 3, against_party: 7 }),
  // Changed caucus mid-Congress: a row for each.
  u({ bioguide_id: "X1", caucus: "R", with_party: 10, against_party: 6 }),
  u({ bioguide_id: "X1", caucus: "D", with_party: 30, against_party: 2, independent: true }),
  u({ bioguide_id: "H1", caucus: "R", chamber: "house", with_party: 400, against_party: 40 }),
];

describe("counted", () => {
  it("drops nomination rows unless switched on", () => {
    expect(counted(unity, false).some((r) => r.nomination)).toBe(false);
    expect(counted(unity, true)).toHaveLength(unity.length);
  });
});

describe("partyUnity", () => {
  it("pools a chamber's yeas and nays by party, counting each member once", () => {
    const off = partyUnity(unity, "senate", false);
    expect(off).toEqual([
      { caucus: "D", members: 3, withParty: 215, against: 17, present: 0, notVoting: 5, independents: true },
      { caucus: "R", members: 2, withParty: 90, against: 26, present: 1, notVoting: 0, independents: false },
    ]);
    const on = partyUnity(unity, "senate", true);
    expect(on.find((p) => p.caucus === "D")).toMatchObject({ members: 3, withParty: 265, against: 17 });
    expect(on.find((p) => p.caucus === "R")).toMatchObject({ members: 3, withParty: 93, against: 33 });
  });

  it("keeps chambers apart and leaves out a party with no rows", () => {
    expect(partyUnity(unity, "house", false)).toEqual([
      { caucus: "R", members: 1, withParty: 400, against: 40, present: 0, notVoting: 0, independents: false },
    ]);
    expect(partyUnity([], "house", false)).toEqual([]);
  });
});

describe("partyHeading", () => {
  it("marks a party that counts independents", () => {
    expect(partyHeading("D", true)).toBe("Democrats*");
    expect(partyHeading("R", false)).toBe("Republicans");
  });
});

describe("topDefectors", () => {
  it("ranks members by votes against their party, adding up a member's caucuses", () => {
    const top = topDefectors(unity, "senate", false, 10);
    expect(top.map((d) => [d.bioguide_id, d.against, d.cast])).toEqual([
      ["R1", 20, 100],
      ["D1", 10, 100],
      ["X1", 8, 48],
      ["S1", 5, 100],
    ]);
    expect(top.find((d) => d.bioguide_id === "X1")).toMatchObject({ caucus: "D", caucuses: ["D", "R"], independent: true });
  });

  it("adds nomination votes when switched on, and leaves out members who never voted against their party", () => {
    const top = topDefectors(unity, "senate", true, 2);
    expect(top.map((d) => d.bioguide_id)).toEqual(["R1", "D1"]);
    expect(topDefectors(unity, "senate", true, 10).map((d) => d.bioguide_id)).toContain("R2");
    expect(topDefectors([u({ bioguide_id: "Z", caucus: "D", with_party: 9 })], "senate", false, 10)).toEqual([]);
  });

  it("breaks ties by the higher share, then by id", () => {
    const rows = [
      u({ bioguide_id: "B", caucus: "D", with_party: 90, against_party: 10 }),
      u({ bioguide_id: "A", caucus: "D", with_party: 90, against_party: 10 }),
      u({ bioguide_id: "C", caucus: "D", with_party: 10, against_party: 10 }),
    ];
    expect(topDefectors(rows, "senate", false, 10).map((d) => d.bioguide_id)).toEqual(["C", "A", "B"]);
  });
});

const sides = (over: Partial<SidesRow>): SidesRow => ({
  vote_id: "s-119-1-10",
  chamber: "senate",
  roll_number: 10,
  roll_order: 10,
  voted_at: "2025-02-01T15:00:00+00:00",
  nomination: false,
  alignment: "party_unity",
  d_yea: 45,
  d_nay: 2,
  d_present: 0,
  d_not_voting: 0,
  r_yea: 1,
  r_nay: 52,
  r_present: 0,
  r_not_voting: 0,
  other_yea: 0,
  other_nay: 0,
  other_present: 0,
  other_not_voting: 0,
  d_side: "yea",
  r_side: "nay",
  ...over,
});

describe("againstCount and sidesTallies", () => {
  it("counts the yeas and nays against each party's side", () => {
    expect(againstCount(sides({}))).toBe(3);
    expect(againstCount(sides({ d_side: null, d_yea: 20, d_nay: 20 }))).toBe(1);
  });

  it("lists only groups with members on the roll call", () => {
    expect(sidesTallies(sides({})).map((g) => g.caucus)).toEqual(["D", "R"]);
    expect(sidesTallies(sides({ other_nay: 1 })).map((g) => [g.caucus, g.nay])).toEqual([
      ["D", 2],
      ["R", 52],
      ["I", 1],
    ]);
  });
});

const d = (vote_id: string, bioguide_id: string): DefectionRow => ({
  vote_id,
  bioguide_id,
  chamber: "house",
  voted_at: "2025-03-01T15:00:00+00:00",
  nomination: false,
  caucus: "D",
  party_at_vote: "D",
  position: "nay",
  party_side: "yea",
});

describe("latestDefections", () => {
  /**
   * A fake chamber: party unity roll calls newest first (as vote_party_sides is read, by
   * roll_order), each with `against` Democrats voting against their party.
   */
  const chamber = (against: number[]) => {
    const rollCalls = against.map((k, i) =>
      sides({ vote_id: `h-119-2-${against.length - i}`, roll_number: against.length - i, roll_order: against.length - i, d_yea: 200, d_nay: k, r_yea: 0, r_nay: 210 }),
    );
    const pages: [number, number][] = [];
    const namesAsked: string[] = [];
    const page = async (from: number, to: number) => {
      pages.push([from, to]);
      return rollCalls.slice(from, to + 1);
    };
    // Like party_defections .eq("vote_id").order("bioguide_id").limit(NAMES_PER_VOTE).
    const names = async (voteId: string) => {
      namesAsked.push(voteId);
      const k = rollCalls.find((r) => r.vote_id === voteId)!.d_nay;
      return Array.from({ length: k }, (_, j) => d(voteId, `M${String(j).padStart(3, "0")}`)).slice(0, NAMES_PER_VOTE);
    };
    return { page, names, pages, namesAsked };
  };

  it("keeps five roll calls when the newest has more votes against the party than the old 60-row read", async () => {
    const c = chamber([100, 57, 61, 1, 3, 2, 9]);
    const out = await latestDefections(c.page, c.names, 5);
    expect(out.map((g) => g.sides.vote_id)).toEqual(["h-119-2-7", "h-119-2-6", "h-119-2-5", "h-119-2-4", "h-119-2-3"]);
    expect(out.map((g) => g.rows.length)).toEqual([NAMES_PER_VOTE, NAMES_PER_VOTE, NAMES_PER_VOTE, 1, 3]);
    // "and N more" on the page: againstCount less the names shown.
    expect(out.map((g) => againstCount(g.sides) - g.rows.length)).toEqual([92, 49, 53, 0, 0]);
    expect(c.pages).toEqual([[0, DEFECTION_SCAN - 1]]);
  });

  it("skips roll calls where nobody voted against their party, reading further back when needed", async () => {
    const c = chamber([...Array(DEFECTION_SCAN + 5).fill(0), 4, 0, 2]);
    const out = await latestDefections(c.page, c.names, 5);
    expect(out.map((g) => g.sides.vote_id)).toEqual(["h-119-2-3", "h-119-2-1"]);
    expect(c.pages).toEqual([
      [0, DEFECTION_SCAN - 1],
      [DEFECTION_SCAN, 2 * DEFECTION_SCAN - 1],
    ]);
    expect(c.namesAsked).toEqual(["h-119-2-3", "h-119-2-1"]);
  });

  it("is empty when there are no party unity votes", async () => {
    const c = chamber([]);
    expect(await latestDefections(c.page, c.names, 5)).toEqual([]);
    expect(c.namesAsked).toEqual([]);
  });
});

describe("termIn and memberTag", () => {
  const terms = [
    { chamber: "house", state: "VT", party: "I", start_date: "1991-01-03" },
    { chamber: "senate", state: "VT", party: "I", start_date: "2019-01-03" },
    { chamber: "senate", state: "VT", party: "I", start_date: "2025-01-03" },
    { chamber: "senate", state: "VT", party: "I", start_date: "2027-01-03" },
  ];

  it("picks the chamber's latest term that began before the next Congress", () => {
    expect(termIn(terms, "senate", 119)?.start_date).toBe("2025-01-03");
    expect(termIn(terms, "senate", 120)?.start_date).toBe("2027-01-03");
    expect(termIn(terms, "house", 119)?.start_date).toBe("1991-01-03");
    expect(termIn([], "house", 119)).toBeUndefined();
  });

  it("labels members as the vote pages do, with or without a state", () => {
    expect(memberTag("I", "D", "VT")).toBe("I*-VT");
    expect(memberTag("R", "R", "KY")).toBe("R-KY");
    expect(memberTag("I", "R", undefined)).toBe("I*");
    expect(caucusList(["D", "R"])).toBe("Democrats and Republicans");
  });
});

describe("partyCode and leaderParty", () => {
  it("maps congress-legislators' party names to the roll call codes", () => {
    expect(partyCode("Democrat")).toBe("D");
    expect(partyCode("Republican")).toBe("R");
    expect(partyCode("Independent")).toBe("I");
    expect(partyCode("constructor")).toBe("C");
    expect(partyCode(undefined)).toBe("?");
  });

  it("labels a leader by their term's party, falling back to the unity rows", () => {
    // An independent since mid-Congress who caucuses with Republicans.
    expect(memberTag(leaderParty({ party: "Independent" }, { independent: true, caucus: "R" }), "R", "CA")).toBe("I*-CA");
    expect(memberTag(leaderParty({ party: "Republican" }, { independent: false, caucus: "R" }), "R", "KY")).toBe("R-KY");
    expect(leaderParty(undefined, { independent: true, caucus: "D" })).toBe("I");
    expect(leaderParty(undefined, { independent: false, caucus: "D" })).toBe("D");
  });
});

describe("statsNotReady", () => {
  it("treats a missing or never-filled view as not ready, and anything else as an error", () => {
    expect(statsNotReady({ code: "42P01", message: 'relation "member_unity" does not exist' })).toBe(true);
    expect(statsNotReady({ code: "PGRST205", message: "Could not find the table" })).toBe(true);
    expect(statsNotReady({ code: "55000", message: 'materialized view "vote_party_sides" has not been populated' })).toBe(true);
    expect(statsNotReady({ code: "42501", message: "permission denied" })).toBe(false);
    expect(statsNotReady(null)).toBe(false);
  });
});

describe("readAll", () => {
  const table = Array.from({ length: 2345 }, (_, i) => i);
  const server = (cap: number) => {
    const calls: [number, number][] = [];
    const page = async (from: number, to: number) => {
      calls.push([from, to]);
      return { data: table.slice(from, Math.min(to + 1, from + cap)), error: null, count: table.length };
    };
    return { calls, page };
  };

  it("pages until it has every row", async () => {
    const s = server(1000);
    expect(await readAll("t", s.page)).toEqual(table);
    expect(s.calls).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ]);
  });

  it("keeps going when the server returns fewer rows a page than asked", async () => {
    const s = server(300);
    expect(await readAll("t", s.page)).toEqual(table);
    expect(s.calls).toHaveLength(8);
  });

  it("fails rather than return part of the rows", async () => {
    await expect(readAll("t", async () => ({ data: [], error: null, count: 5 }))).rejects.toThrow("read 0 of 5");
    await expect(readAll("t", async () => ({ data: [1], error: null, count: null }))).rejects.toThrow("no row count");
    await expect(readAll("t", async () => ({ data: null, error: { code: "42501", message: "denied" }, count: null }))).rejects.toThrow(
      "t: denied",
    );
  });

  it("stops at an empty result", async () => {
    expect(await readAll("t", async () => ({ data: [], error: null, count: 0 }))).toEqual([]);
  });
});

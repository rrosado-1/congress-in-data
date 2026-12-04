import { describe, expect, it } from "vitest";
import {
  affiliationDay,
  buildMemberRows,
  combineUnity,
  congressSpan,
  filterMembers,
  memberHref,
  memberListState,
  membersHref,
  memberStatBlocks,
  missedNote,
  missedVotes,
  nominationsParam,
  percent,
  pickNominations,
  seatText,
  sortMembers,
  statsBelongTo,
  termInCongress,
  type MemberWithTerms,
  type MissedRow,
  type UnityRow,
} from "../lib/member-stats";
import { newestDefections, readAll, statsNotReady } from "../lib/members";
import { COUNT_NOMINATIONS_BY_DEFAULT } from "../lib/vote-math";

const unity = (over: Partial<UnityRow> & Pick<UnityRow, "bioguide_id">): UnityRow => ({
  congress: 119,
  chamber: "house",
  caucus: "D",
  nomination: false,
  unity_votes: 10,
  with_party: 9,
  against_party: 1,
  present: 0,
  not_voting: 0,
  independent: false,
  last_voted_at: "2026-11-20T15:00:00Z",
  ...over,
});

const missed = (over: Partial<MissedRow> & Pick<MissedRow, "bioguide_id">): MissedRow => ({
  congress: 119,
  chamber: "house",
  roll_calls: 100,
  yea: 50,
  nay: 45,
  present: 0,
  not_voting: 5,
  nomination_roll_calls: 0,
  nomination_not_voting: 0,
  first_voted_at: "2025-01-07T15:00:00Z",
  last_voted_at: "2026-11-20T15:00:00Z",
  independent: false,
  span_roll_calls: 100,
  unlisted_roll_calls: 0,
  coverage: "every_roll_call",
  ...over,
});

const person = (id: string, first: string, last: string, party: string, caucus: string | null, state: string, chamber: "house" | "senate", over: Partial<MemberWithTerms> = {}): MemberWithTerms => ({
  bioguide_id: id,
  first_name: first,
  last_name: last,
  full_name: `${first} ${last}`,
  terms: [{ chamber, state, district: chamber === "house" ? 3 : null, party, caucus, start_date: "2025-01-03", end_date: chamber === "house" ? "2027-01-03" : "2031-01-03" }],
  party_periods: [],
  ...over,
});

describe("the nomination switch", () => {
  it("defaults to the owner's choice (nominations left out) and reads only on or off, as /parties does", () => {
    expect(COUNT_NOMINATIONS_BY_DEFAULT).toBe(false);
    expect(pickNominations(undefined)).toBe(false);
    expect(pickNominations("on")).toBe(true);
    expect(pickNominations("off")).toBe(false);
    for (const v of ["yes", "1", "ON", "include", ["on"], ""]) expect(pickNominations(v)).toBe(COUNT_NOMINATIONS_BY_DEFAULT);
    expect(nominationsParam(false)).toBeNull();
    expect(nominationsParam(true)).toBe("on");
    expect(memberHref("S000033", false)).toBe("/members/S000033");
    expect(memberHref("S000033", true)).toBe("/members/S000033?nominations=on");
    expect(memberHref("S000033", false, 120)).toBe("/members/S000033?congress=120");
    expect(memberHref("S000033", true, 120)).toBe("/members/S000033?nominations=on&congress=120");
  });
});

describe("unity", () => {
  it("leaves nomination rows out unless asked, and adds them in when asked", () => {
    const rows = [
      unity({ bioguide_id: "A", chamber: "senate", unity_votes: 100, with_party: 90, against_party: 8, present: 1, not_voting: 1 }),
      unity({ bioguide_id: "A", chamber: "senate", nomination: true, unity_votes: 50, with_party: 50, against_party: 0 }),
    ];
    expect(combineUnity(rows, false)).toMatchObject({ unityVotes: 100, withParty: 90, againstParty: 8, present: 1, notVoting: 1, score: 90 / 98 });
    expect(combineUnity(rows, true)).toMatchObject({ unityVotes: 150, withParty: 140, againstParty: 8, score: 140 / 148 });
  });

  it("splits a member who changed caucus, and combines both parts", () => {
    const u = combineUnity(
      [
        unity({ bioguide_id: "SW", caucus: "D", unity_votes: 4, with_party: 3, against_party: 1 }),
        unity({ bioguide_id: "SW", caucus: "R", unity_votes: 6, with_party: 2, against_party: 4, independent: true }),
      ],
      false,
    )!;
    expect(u.byCaucus.map((p) => [p.caucus, p.score])).toEqual([
      ["R", 2 / 6],
      ["D", 3 / 4],
    ]);
    expect(u.score).toBe(5 / 10);
    expect(u.independent).toBe(true);
  });

  it("has no score without rows (an independent with no caucus) or without a yea or nay", () => {
    expect(combineUnity([], false)).toBeNull();
    expect(combineUnity([unity({ bioguide_id: "N", nomination: true })], false)).toBeNull();
    expect(combineUnity([unity({ bioguide_id: "P", with_party: 0, against_party: 0, present: 3, not_voting: 7 })], false)?.score).toBeNull();
  });
});

describe("missed votes", () => {
  it("is a rate for a voting member", () => {
    expect(missedVotes(missed({ bioguide_id: "A" }))).toEqual({ kind: "rate", missed: 5, rollCalls: 100, rate: 0.05, partial: false });
    expect(missedNote(missedVotes(missed({ bioguide_id: "A" })), "house")).toBeNull();
  });

  it("is over the roll calls they may vote in for a delegate, with a note", () => {
    const m = missedVotes(missed({ bioguide_id: "DEL", roll_calls: 85, not_voting: 4, coverage: "some_roll_calls" }));
    expect(m).toMatchObject({ kind: "rate", partial: true, rollCalls: 85 });
    expect(missedNote(m, "house")).toMatch(/delegates and the Resident Commissioner/);
  });

  it("shows no rate for the Speaker, only a note", () => {
    const m = missedVotes(missed({ bioguide_id: "SPK", roll_calls: 539, not_voting: 0, coverage: "only_when_voting" }));
    expect(m).toEqual({ kind: "only_when_voting", voted: 539 });
    expect(missedNote(m, "house")).toMatch(/only on roll calls the Speaker votes in/);
  });

  it("has nothing to show without roll calls", () => {
    expect(missedVotes(null)).toEqual({ kind: "none" });
    expect(missedVotes(missed({ bioguide_id: "Z", roll_calls: 0, not_voting: 0 }))).toEqual({ kind: "none" });
  });
});

describe("percent", () => {
  it("rounds to one decimal without claiming 0% or 100% for what isn't", () => {
    expect(percent(0)).toBe("0%");
    expect(percent(1)).toBe("100%");
    expect(percent(0.9342)).toBe("93.4%");
    expect(percent(0.0004)).toBe("<0.1%");
    expect(percent(0.99996)).toBe(">99.9%");
    expect(percent(null)).toBe("–");
    expect(percent(Number.NaN)).toBe("–");
  });
});

describe("the members of a Congress", () => {
  it("spans January 3 to January 3, and a term ending on the first day belongs to the Congress before", () => {
    expect(congressSpan(119)).toEqual({ start: "2025-01-03", end: "2027-01-03" });
    expect(congressSpan(120)).toEqual({ start: "2027-01-03", end: "2029-01-03" });
    expect(termInCongress({ start_date: "2023-01-03", end_date: "2025-01-03" }, 119)).toBe(false);
    expect(termInCongress({ start_date: "2021-01-03", end_date: "2027-01-03" }, 119)).toBe(true);
    expect(termInCongress({ start_date: "2027-01-03", end_date: "2033-01-03" }, 119)).toBe(false);
    expect(termInCongress({ start_date: "2025-06-10", end_date: null }, 119)).toBe(true);
    expect(affiliationDay(119, "2026-12-02")).toBe("2026-12-02");
    expect(affiliationDay(119, "2027-05-01")).toBe("2027-01-02");
  });

  const members = [
    person("S000033", "Bernard", "Sanders", "Independent", "Democrat", "VT", "senate"),
    person("I000001", "Ina", "Nocaucus", "Independent", null, "NY", "house"),
    person("D000001", "Dana", "Démocrate", "Democrat", null, "CA", "house"),
    person("R000001", "Ray", "Republican", "Republican", null, "TX", "house"),
    person("SPK0001", "Sam", "Speaker", "Republican", null, "LA", "house"),
    person("DEL0001", "Del", "Egate", "Democrat", null, "DC", "house", {
      terms: [{ chamber: "house", state: "DC", district: 0, party: "Democrat", caucus: null, start_date: "2025-01-03", end_date: "2027-01-03" }],
    }),
    // Switched mid-Congress: Democrat, then a Republican from March 19, 2026.
    person("SW00001", "Swen", "Switcher", "Democrat", null, "OH", "house", {
      party_periods: [
        { start_date: "2025-01-03", end_date: "2026-03-18", party: "Democrat", caucus: null },
        { start_date: "2026-03-19", end_date: null, party: "Republican", caucus: null },
      ],
    }),
    // Moved from the House to the Senate during the Congress.
    person("M000001", "Mo", "Mover", "Republican", null, "FL", "house", {
      terms: [
        { chamber: "house", state: "FL", district: 7, party: "Republican", caucus: null, start_date: "2025-01-03", end_date: "2025-06-01" },
        { chamber: "senate", state: "FL", district: null, party: "Republican", caucus: null, start_date: "2025-06-02", end_date: "2027-01-03" },
      ],
    }),
    // Left at the end of the 118th: not a member of the 119th.
    person("OLD0001", "Olive", "Gone", "Democrat", null, "WA", "house", {
      terms: [{ chamber: "house", state: "WA", district: 1, party: "Democrat", caucus: null, start_date: "2023-01-03", end_date: "2025-01-03" }],
    }),
  ];
  const rows = buildMemberRows({
    congress: 119,
    members,
    unity: [
      unity({ bioguide_id: "S000033", chamber: "senate", independent: true, with_party: 95, against_party: 5 }),
      unity({ bioguide_id: "S000033", chamber: "senate", nomination: true, with_party: 40, against_party: 0 }),
      unity({ bioguide_id: "D000001", with_party: 99, against_party: 1 }),
      unity({ bioguide_id: "R000001", caucus: "R", with_party: 80, against_party: 20 }),
      unity({ bioguide_id: "SPK0001", caucus: "R", with_party: 50, against_party: 0 }),
      unity({ bioguide_id: "SW00001", caucus: "D", with_party: 10, against_party: 0 }),
      unity({ bioguide_id: "SW00001", caucus: "R", with_party: 5, against_party: 5 }),
      unity({ bioguide_id: "M000001", caucus: "R", with_party: 10, against_party: 0 }),
      unity({ bioguide_id: "M000001", chamber: "senate", caucus: "R", with_party: 7, against_party: 3 }),
      // A member the stats list but no term covers (records lag behind): still listed.
      unity({ bioguide_id: "X000001", caucus: "R" }),
      // Another Congress: ignored.
      unity({ bioguide_id: "D000001", congress: 118, with_party: 1, against_party: 99 }),
    ],
    missed: [
      missed({ bioguide_id: "S000033", chamber: "senate", not_voting: 2 }),
      missed({ bioguide_id: "I000001", not_voting: 10 }),
      missed({ bioguide_id: "D000001", not_voting: 1 }),
      missed({ bioguide_id: "R000001", not_voting: 30 }),
      missed({ bioguide_id: "SPK0001", roll_calls: 60, not_voting: 0, coverage: "only_when_voting" }),
      missed({ bioguide_id: "DEL0001", roll_calls: 20, not_voting: 2, coverage: "some_roll_calls" }),
    ],
    includeNominations: false,
    today: "2026-12-02",
  });
  const get = (id: string, chamber = "house") => rows.find((r) => r.bioguide_id === id && r.chamber === chamber)!;

  it("lists every member with a term in the Congress, one row per chamber, plus members only the stats name", () => {
    expect(rows.map((r) => `${r.bioguide_id}:${r.chamber}`).sort()).toEqual(
      [
        "D000001:house",
        "DEL0001:house",
        "I000001:house",
        "M000001:house",
        "M000001:senate",
        "R000001:house",
        "S000033:senate",
        "SPK0001:house",
        "SW00001:house",
        "X000001:house",
      ].sort(),
    );
  });

  it("counts an independent with their caucus and an independent with no caucus as their own group", () => {
    expect(get("S000033", "senate")).toMatchObject({ group: "D", affiliation: { party: "I", caucus: "D", state: "VT" } });
    expect(get("S000033", "senate").unity?.score).toBe(0.95);
    expect(get("I000001")).toMatchObject({ group: "I", unity: null, missed: { kind: "rate", rate: 0.1 } });
  });

  it("uses the party a switcher has now, and notes the change", () => {
    expect(get("SW00001")).toMatchObject({ group: "R", changedCaucus: true });
    expect(get("SW00001").unity?.score).toBe(15 / 20);
    expect(get("D000001").changedCaucus).toBe(false);
  });

  it("marks a member who left a chamber or joined it mid-term, and no one else", () => {
    expect(get("M000001")).toMatchObject({ left: "2025-06-01", joined: null });
    expect(get("M000001", "senate")).toMatchObject({ joined: "2025-06-02", left: null });
    expect(get("D000001")).toMatchObject({ joined: null, left: null });
    expect(get("DEL0001")).toMatchObject({ joined: null, left: null });
  });

  it("keeps each chamber's figures apart and the seat from that chamber's term", () => {
    expect(get("M000001")).toMatchObject({ district: 7 });
    expect(get("M000001", "senate")).toMatchObject({ district: null });
    expect(get("M000001", "senate").unity?.score).toBe(0.7);
    expect(get("X000001")).toMatchObject({ name: "X000001", group: "?", state: "" });
  });

  it("filters by chamber, party, state and name (any case, accents ignored)", () => {
    expect(filterMembers(rows, { chamber: "senate", party: "all", state: "", q: "" }).map((r) => r.bioguide_id).sort()).toEqual(["M000001", "S000033"]);
    expect(filterMembers(rows, { chamber: "all", party: "D", state: "", q: "" }).map((r) => r.bioguide_id).sort()).toEqual(["D000001", "DEL0001", "S000033"]);
    expect(filterMembers(rows, { chamber: "all", party: "I", state: "", q: "" }).map((r) => r.bioguide_id)).toEqual(["I000001"]);
    expect(filterMembers(rows, { chamber: "all", party: "all", state: "VT", q: "" }).map((r) => r.bioguide_id)).toEqual(["S000033"]);
    expect(filterMembers(rows, { chamber: "all", party: "all", state: "", q: "democrate" }).map((r) => r.bioguide_id)).toEqual(["D000001"]);
    expect(filterMembers(rows, { chamber: "all", party: "all", state: "", q: "  BERNARD   sanders " }).map((r) => r.bioguide_id)).toEqual(["S000033"]);
  });

  it("searches the first name on record as well as the full name (Chuck Schumer, Bernie Sanders)", () => {
    const people = [
      person("S000148", "Chuck", "Schumer", "Democrat", null, "NY", "senate", { full_name: "Charles E. Schumer" }),
      person("S000033", "Bernie", "Sanders", "Independent", "Democrat", "VT", "senate", { full_name: "Bernard Sanders" }),
      person("H001076", "Maggie", "Hassan", "Democrat", null, "NH", "senate", { full_name: "Margaret Wood Hassan" }),
      person("D000594", "Mónica", "De La Cruz", "Republican", null, "TX", "house", { full_name: "Monica De La Cruz" }),
      person("B001315", "Nicole (Nikki)", "Budzinski", "Democrat", null, "IL", "house", { full_name: "Nikki Budzinski" }),
    ];
    const list = buildMemberRows({ congress: 119, members: people, unity: [], missed: [], includeNominations: false, today: "2026-12-02" });
    const find = (q: string) => filterMembers(list, { chamber: "all", party: "all", state: "", q }).map((r) => r.bioguide_id).sort();
    expect(find("Chuck Schumer")).toEqual(["S000148"]);
    expect(find("charles schumer")).toEqual(["S000148"]);
    expect(find("BERNIE sanders")).toEqual(["S000033"]);
    expect(find("Maggie Hassan")).toEqual(["H001076"]);
    expect(find("margaret wood")).toEqual(["H001076"]);
    expect(find("monica de la cruz")).toEqual(["D000594"]);
    expect(find("nikki")).toEqual(["B001315"]);
    // Every word has to match somewhere.
    expect(find("Chuck Sanders")).toEqual([]);
    // The name shown is still the full name.
    expect(list.find((r) => r.bioguide_id === "S000148")?.name).toBe("Charles E. Schumer");
  });

  it("sorts by unity and missed votes, with members lacking the figure last either way", () => {
    const unityAsc = sortMembers(rows, "unity_asc").map((r) => r.bioguide_id);
    expect(unityAsc.slice(0, 2)).toEqual(["M000001", "SW00001"]);
    expect(unityAsc.at(-1)).toBe("I000001");
    const unityDesc = sortMembers(rows, "unity_desc").map((r) => r.bioguide_id);
    expect(unityDesc.at(-1)).toBe("I000001");
    const missedDesc = sortMembers(rows, "missed_desc").map((r) => r.bioguide_id);
    expect(missedDesc[0]).toBe("R000001");
    // The Speaker has no rate: last, not first with 0%.
    expect(sortMembers(rows, "missed_asc").map((r) => r.bioguide_id).indexOf("SPK0001")).toBeGreaterThan(sortMembers(rows, "missed_asc").map((r) => r.bioguide_id).indexOf("D000001"));
    expect(missedDesc.slice(-1)[0]).not.toBe("R000001");
    const byName = sortMembers(rows, "name").map((r) => r.bioguide_id);
    expect(byName[0]).toBe("D000001");
  });

  it("counts nominations only when asked", () => {
    const withNoms = buildMemberRows({
      congress: 119,
      members,
      unity: [
        unity({ bioguide_id: "S000033", chamber: "senate", with_party: 95, against_party: 5 }),
        unity({ bioguide_id: "S000033", chamber: "senate", nomination: true, with_party: 40, against_party: 0 }),
      ],
      missed: [],
      includeNominations: true,
      today: "2026-12-02",
    });
    expect(withNoms.find((r) => r.bioguide_id === "S000033")?.unity?.score).toBe(135 / 140);
  });

  it("leaves out a former member a roll call still lists, but keeps members the records haven't caught up with", () => {
    const people = [
      person("D000001", "Dana", "Démocrate", "Democrat", null, "CA", "house"),
      // Left the House in November 2024, yet listed Not Voting on the 119th's opening quorum call.
      person("G000578", "Matt", "Gaetz", "Republican", null, "FL", "house", {
        terms: [
          { chamber: "house", state: "FL", district: 1, party: "Republican", caucus: null, start_date: "2021-01-03", end_date: "2023-01-03" },
          { chamber: "house", state: "FL", district: 1, party: "Republican", caucus: null, start_date: "2023-01-03", end_date: "2024-11-13" },
        ],
      }),
      // A stub (a bill sponsor congress-legislators doesn't list yet) and a member with no terms on record.
      person("STUB001", "Stu", "Stub", "Democrat", null, "OR", "house", { is_stub: true, terms: [] }),
      person("NOTERM1", "Nora", "Noterms", "Republican", null, "UT", "house", { terms: [] }),
    ];
    const list = buildMemberRows({
      congress: 119,
      members: people,
      unity: [unity({ bioguide_id: "G000578", caucus: "R" }), unity({ bioguide_id: "STUB001" }), unity({ bioguide_id: "NOTERM1", caucus: "R" })],
      missed: [
        missed({ bioguide_id: "D000001", roll_calls: 600, not_voting: 6 }),
        missed({ bioguide_id: "G000578", roll_calls: 1, yea: 0, nay: 0, not_voting: 1 }),
        missed({ bioguide_id: "STUB001" }),
        missed({ bioguide_id: "NOTERM1" }),
        // The unknown member (no row at all) is kept too.
        missed({ bioguide_id: "X000002" }),
      ],
      includeNominations: false,
      today: "2026-12-02",
    });
    expect(list.map((r) => r.bioguide_id).sort()).toEqual(["D000001", "NOTERM1", "STUB001", "X000002"]);
    expect(sortMembers(list, "missed_desc")[0]?.bioguide_id).not.toBe("G000578");
    // The same member's 118th figures still belong to the 118th.
    const old = buildMemberRows({ congress: 118, members: people, unity: [], missed: [missed({ bioguide_id: "G000578", congress: 118 })], includeNominations: false, today: "2026-12-02" });
    expect(old.map((r) => r.bioguide_id)).toEqual(["G000578"]);

    expect(statsBelongTo(people[1], 119)).toBe(false);
    expect(statsBelongTo(people[1], 118)).toBe(true);
    expect(statsBelongTo(people[2], 119)).toBe(true);
    expect(statsBelongTo(people[3], 119)).toBe(true);
    expect(statsBelongTo(undefined, 119)).toBe(true);
  });

  it("writes a seat", () => {
    expect(seatText("house", "CA", 12)).toBe("CA-12");
    expect(seatText("house", "VT", 0)).toBe("VT at large");
    expect(seatText("senate", "VT", null)).toBe("VT");
  });
});

describe("the list's address", () => {
  it("reads known values and falls back on anything else", () => {
    expect(memberListState({}, 119)).toEqual({ congress: 119, chamber: "all", party: "all", state: "", q: "", sort: "name", nominations: false });
    expect(memberListState({ chamber: "senate", party: "r", state: "vt", q: "  King ", sort: "missed_desc", nominations: "on" }, 119)).toEqual({
      congress: 119,
      chamber: "senate",
      party: "R",
      state: "VT",
      q: "King",
      sort: "missed_desc",
      nominations: true,
    });
    const bad = memberListState({ chamber: "both", party: "G", state: "XX", q: "x".repeat(61), sort: "__proto__", nominations: "maybe" }, 119);
    expect(bad).toEqual({ congress: 119, chamber: "all", party: "all", state: "", q: "", sort: "name", nominations: false });
    expect(memberListState({ chamber: ["house", "senate"], state: ["VT"], q: ["a"] }, 119)).toMatchObject({ chamber: "all", state: "", q: "" });
    expect(memberListState({ state: "constructor", sort: "toString" }, 119)).toMatchObject({ state: "", sort: "name" });
  });

  it("leaves defaults out", () => {
    const s = memberListState({}, 119);
    expect(membersHref(s, {}, 119)).toBe("/members");
    expect(membersHref(s, { congress: 119, chamber: "house", party: "D", state: "CA", q: "Lee", sort: "unity_asc", nominations: true }, 120)).toBe(
      "/members?congress=119&chamber=house&party=D&state=CA&q=Lee&sort=unity_asc&nominations=on",
    );
  });
});

describe("the member page's blocks", () => {
  it("gives one block per Congress and chamber, newest first, with the switch only where nominations matter", () => {
    const blocks = memberStatBlocks(
      [
        unity({ bioguide_id: "A", congress: 119, chamber: "senate" }),
        unity({ bioguide_id: "A", congress: 119, chamber: "senate", nomination: true }),
        unity({ bioguide_id: "A", congress: 120, chamber: "senate" }),
      ],
      [missed({ bioguide_id: "A", congress: 119, chamber: "house" }), missed({ bioguide_id: "A", congress: 120, chamber: "senate" })],
      false,
      {
        terms: [
          { start_date: "2023-01-03", end_date: "2025-01-03" },
          { start_date: "2025-01-03", end_date: "2031-01-03" },
        ],
      },
    );
    expect(blocks.map((b) => [b.congress, b.chamber, b.hasNominations, b.unity?.unityVotes ?? null, b.missed.kind])).toEqual([
      [120, "senate", false, 10, "rate"],
      [119, "house", false, null, "rate"],
      [119, "senate", true, 10, "none"],
    ]);
  });

  it("leaves out Congresses the member's terms don't cover, as the list does", () => {
    const gaetz = {
      is_stub: false,
      terms: [
        { start_date: "2021-01-03", end_date: "2023-01-03" },
        { start_date: "2023-01-03", end_date: "2024-11-13" },
      ],
    };
    const u = [unity({ bioguide_id: "G000578", congress: 118, caucus: "R" })];
    const m = [missed({ bioguide_id: "G000578", congress: 119, roll_calls: 1, not_voting: 1 }), missed({ bioguide_id: "G000578", congress: 118 })];
    expect(memberStatBlocks(u, m, false, gaetz).map((b) => [b.congress, b.chamber])).toEqual([[118, "house"]]);
    // A stub or a member with no terms yet keeps every block.
    expect(memberStatBlocks(u, m, false, { is_stub: true, terms: [] }).map((b) => b.congress)).toEqual([119, 118]);
    expect(memberStatBlocks(u, m, false, { terms: [] }).map((b) => b.congress)).toEqual([119, 118]);
  });
});

describe("latest votes against the party", () => {
  it("orders roll calls in the same minute by roll_order, newest first", () => {
    const d = (vote_id: string, voted_at: string) => ({ vote_id, voted_at });
    const rows = [
      d("h-119-1-99", "2025-03-05T18:30:00+00:00"),
      // Three in one minute; by vote_id as a string "h-119-1-100" would sort below "h-119-1-98".
      d("h-119-1-98", "2025-03-05T18:31:00+00:00"),
      d("h-119-1-100", "2025-03-05T18:31:00+00:00"),
      d("h-119-1-101", "2025-03-05T18:31:00+00:00"),
      d("h-119-1-100", "2025-03-05T18:31:00+00:00"),
      d("h-119-1-200", "2025-04-01T14:00:00+00:00"),
    ];
    const order = new Map([
      ["h-119-1-98", 98],
      ["h-119-1-99", 99],
      ["h-119-1-100", 100],
      ["h-119-1-101", 101],
      ["h-119-1-200", 200],
    ]);
    expect(newestDefections(rows, order, 10).map((r) => r.vote_id)).toEqual(["h-119-1-200", "h-119-1-101", "h-119-1-100", "h-119-1-98", "h-119-1-99"]);
    expect(newestDefections(rows, order, 3).map((r) => r.vote_id)).toEqual(["h-119-1-200", "h-119-1-101", "h-119-1-100"]);
  });
});

describe("reads", () => {
  it("pages past the API's 1,000-row cut until a short page", async () => {
    const all = Array.from({ length: 2345 }, (_, i) => i);
    const calls: [number, number][] = [];
    const r = await readAll<number>(async (from, to) => {
      calls.push([from, to]);
      return { data: all.slice(from, Math.min(to + 1, from + 1000)), error: null };
    });
    expect(r.data).toEqual(all);
    expect(r.capped).toBe(false);
    expect(calls).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ]);
    const exact = await readAll<number>(async (from) => ({ data: from < 1000 ? all.slice(0, 1000) : [], error: null }));
    expect(exact.data).toHaveLength(1000);
  });

  it("keeps reading to the exact count when the server returns fewer rows than asked (a lower max rows)", async () => {
    const all = Array.from({ length: 545 }, (_, i) => i);
    const calls: number[] = [];
    const r = await readAll<number>(async (from, to) => {
      calls.push(from);
      return { data: all.slice(from, Math.min(to + 1, from + 100)), error: null, count: all.length };
    });
    expect(r.data).toEqual(all);
    expect(calls).toEqual([0, 100, 200, 300, 400, 500]);
    const failing = await readAll<number>(async () => ({ data: null, error: { code: "55000", message: "x", details: "", hint: "", name: "PostgrestError" } as never }));
    expect(failing.error?.code).toBe("55000");
  });

  it("treats a view that isn't there or was never filled as not ready", () => {
    expect(statsNotReady({ code: "55000", message: 'materialized view "member_unity" has not been populated' })).toBe(true);
    expect(statsNotReady({ code: "42P01", message: "relation does not exist" })).toBe(true);
    expect(statsNotReady({ code: "PGRST205", message: "Could not find the table" })).toBe(true);
    expect(statsNotReady({ code: "42501", message: "permission denied" })).toBe(false);
    expect(statsNotReady(null)).toBe(false);
  });
});

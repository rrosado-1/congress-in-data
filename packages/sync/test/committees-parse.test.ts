/**
 * The committee parsers against the probe's files of Dec 2, 2026 (test/fixtures/committees/), and
 * the whole committees step on them: real parsers, a fake Congress.gov and congress-legislators
 * serving the saved files, and the real store on a migrated PGlite.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RequestBudget } from "../src/budget.js";
import { systemCodeForMembershipKey } from "../src/committees/codes.js";
import {
  cleanCommitteeName,
  normalizeTitle,
  parseCongressGovCommitteeList,
  parseLegislatorsCommittees,
  parseMembership,
  type CongressGovCommittee,
} from "../src/committees/parse.js";
import { runCommittees } from "../src/committees/run.js";
import { RunGuard } from "../src/guard.js";
import { Throttle } from "../src/http.js";
import type { JobContext } from "../src/jobs/context.js";
import { congressLegislatorsFiles } from "../src/sources/congress-legislators.js";
import { migratedDb } from "./pglite.js";
import { pgliteSql } from "./pglite-sql.js";

const DIR = new URL("./fixtures/committees/", import.meta.url);
const raw = (file: string) => readFileSync(new URL(file, DIR), "utf8");
const load = (file: string): unknown => JSON.parse(raw(file));

/** Every distinct committee code in bill_committees on Dec 2, 2026 (live database, SELECT only). */
const STORED_DEC_2 = (
  "hlig00 hsag00 hsag03 hsag14 hsag15 hsag16 hsag22 hsag29 hsap00 hsas00 hsba00 hsbu00 hsed00 hsfa00 hsgo00 hsha00 hshm00 " +
  "hshm05 hshm07 hshm08 hshm09 hshm11 hshm12 hsif00 hsif03 hsif14 hsif16 hsif17 hsif18 hsii00 hsii06 hsii10 hsii13 hsii24 " +
  "hsju00 hspw00 hspw02 hspw05 hspw07 hspw12 hspw13 hspw14 hsru00 hssm00 hsso00 hssy00 hsvr00 hsvr03 hsvr08 hsvr09 hsvr10 " +
  "hswm00 slia00 ssaf00 ssaf14 ssbk00 sscm00 sseg00 sseg03 sseg04 ssev00 ssfi00 ssfr00 ssga00 sshr00 ssju00 ssra00 sssb00 ssva00"
).split(" ");

const LIST_FILES = ["committee-119-house.json", "committee-119-house-offset-136.json", "committee-119-senate.json", "committee-119-senate-offset-91.json", "committee-119-joint.json"];
const congressGovCodes = () => new Set(LIST_FILES.flatMap((f) => parseCongressGovCommitteeList(load(f)).items.map((i) => i.code)));

describe("parseCongressGovCommitteeList on the saved pages", () => {
  it("reads the House's first page: committees and subcommittees as entries of their own, with parents", () => {
    const page = parseCongressGovCommitteeList(load("committee-119-house.json"));
    expect(page).toMatchObject({ count: 137, entries: 136, skipped: [], notes: [] });
    expect(page.items).toHaveLength(136);
    expect(page.items.every((i) => i.listed && i.chamber === "house")).toBe(true);
    const byCode = new Map(page.items.map((i) => [i.code, i]));
    expect(byCode.get("hsju00")).toEqual({ code: "hsju00", chamber: "house", name: "Judiciary Committee", type: "Standing", parentCode: null, listed: true });
    expect(byCode.get("hsju13")).toMatchObject({ type: "Subcommittee", parentCode: "hsju00" });
    // Parents come from the list, never the code: these two don't share their committee's prefix.
    expect(byCode.get("hlqj00")).toMatchObject({ type: "Select", parentCode: "hsju00" });
    expect(byCode.get("hzgo34")).toMatchObject({ type: "Task Force", parentCode: "hsgo00" });
    expect(byCode.get("hlig00")).toMatchObject({ type: "Select", parentCode: null });
    const types = new Map<string, number>();
    for (const i of page.items) types.set(i.type!, (types.get(i.type!) ?? 0) + 1);
    expect(Object.fromEntries(types)).toEqual({ Subcommittee: 110, Standing: 21, Select: 3, "Commission or Caucus": 1, "Task Force": 1 });
  });

  it("reads the House's offset page (hsru00 again) and the Senate's empty one", () => {
    const house = parseCongressGovCommitteeList(load("committee-119-house-offset-136.json"));
    expect(house).toMatchObject({ count: 137, entries: 1 });
    // Its subcommittees come along nested (not listed on this page); the first page listed all three.
    expect(house.items.map((i) => [i.code, i.listed])).toEqual([["hsru00", true], ["hsru02", false], ["hsru04", false]]);
    expect(parseCongressGovCommitteeList(load("committee-119-senate-offset-91.json"))).toEqual({ items: [], skipped: [], notes: [], count: 92, entries: 0 });
  });

  it("adds the Senate subcommittees found only nested under their committee", () => {
    const page = parseCongressGovCommitteeList(load("committee-119-senate.json"));
    expect(page).toMatchObject({ count: 92, entries: 91, skipped: [] });
    const nested = page.items.filter((i) => !i.listed);
    expect(nested.map((i) => [i.code, i.parentCode, i.type, i.chamber]).sort()).toEqual([
      ["ssap07", "ssap00", null, "senate"],
      ["ssga19", "ssga00", null, "senate"],
      ["ssju27", "ssju00", null, "senate"],
      ["sscm39", "sscm00", null, "senate"],
    ].sort());
    // Two Senate appropriations subcommittees are typed Standing, with their parent.
    expect(page.items.find((i) => i.code === "ssap18")).toMatchObject({ type: "Standing", parentCode: "ssap00" });
  });

  it("collapses the doubled word in ssev10's name, listed and nested", () => {
    const page = parseCongressGovCommitteeList(load("committee-119-senate.json"));
    expect(raw("committee-119-senate.json")).toContain("Safety Subcommittee Subcommittee");
    expect(page.items.find((i) => i.code === "ssev10")?.name).toBe("Clean Air, Climate, and Nuclear Innovation and Safety Subcommittee");
    expect(page.items.filter((i) => /\b(\w+) \1$/i.test(i.name))).toEqual([]);
    // Nested only, too.
    const nested = parseCongressGovCommitteeList({
      committees: [{ chamber: "Senate", name: "Parent Committee", systemCode: "zzev00", subcommittees: [{ name: "Child Subcommittee  subcommittee", systemCode: "zzev10" }] }],
    });
    expect(nested.items.map((i) => i.name)).toEqual(["Parent Committee", "Child Subcommittee"]);
  });

  it("collapses only a repeated last word", () => {
    expect(cleanCommitteeName("Courts Subcommittee Subcommittee Subcommittee")).toBe("Courts Subcommittee");
    expect(cleanCommitteeName("Judiciary Committee")).toBe("Judiciary Committee");
    expect(cleanCommitteeName("Ways and Means and Means Committee")).toBe("Ways and Means and Means Committee");
    expect(cleanCommitteeName("Task Force on Force")).toBe("Task Force on Force");
  });

  it("reads the joint list: three codes for the Joint Economic Committee", () => {
    const page = parseCongressGovCommitteeList(load("committee-119-joint.json"));
    expect(page.items.map((i) => i.code).sort()).toEqual(["jcpk00", "jcse00", "jcuc00", "jhje00", "jjec00", "jslc00", "jspr00", "jstx00", "jsec00"].sort());
    expect(page.items.filter((i) => i.name === "Joint Economic Committee").map((i) => i.code).sort()).toEqual(["jhje00", "jjec00", "jsec00"]);
    expect(page.items.every((i) => i.chamber === "joint" && i.parentCode === null)).toBe(true);
  });

  it("names every code bill_committees held on Dec 2", () => {
    const codes = congressGovCodes();
    expect(STORED_DEC_2.filter((c) => !codes.has(c))).toEqual([]);
  });

  it("skips entries it can't read, and refuses a document that isn't a list", () => {
    const page = parseCongressGovCommitteeList({
      committees: [
        { chamber: "House", name: "Fine", systemCode: "zzju00", committeeTypeCode: "Standing", subcommittees: [{ name: "Nested", systemCode: "zzju01" }, { name: "Bad" }] },
        { chamber: "House", name: "No code" },
        { chamber: "Moon", name: "Odd chamber", systemCode: "zzmo00" },
        { chamber: "House", name: "Bad parent", systemCode: "zzju02", parent: { systemCode: "x" } },
        "not an object",
      ],
    });
    expect(page.items.map((i: CongressGovCommittee) => [i.code, i.listed, i.parentCode])).toEqual([["zzju00", true, null], ["zzju01", false, "zzju00"]]);
    expect(page.skipped.map((s) => s.at)).toEqual(["committees[1]", "committees[2]", "committees[3]", "committees[4]", "committees[0].subcommittees[1]"]);
    expect(page.count).toBeNull();
    expect(() => parseCongressGovCommitteeList({ error: "x" })).toThrow(/no committees array/);
  });
});

describe("parseLegislatorsCommittees on committees-current.json", () => {
  const parsed = parseLegislatorsCommittees(load("congress-legislators-committees-current.json"));

  it("reads 49 committees and their 181 subcommittees, every one a code Congress.gov lists", () => {
    expect(parsed.skipped).toEqual([]);
    expect(parsed.items.filter((i) => i.parentCode === null)).toHaveLength(49);
    expect(parsed.items.filter((i) => i.parentCode !== null)).toHaveLength(181);
    const codes = congressGovCodes();
    expect(parsed.items.filter((i) => !codes.has(i.code)).map((i) => i.code)).toEqual([]);
  });

  it("maps IDs, aliases included, and keeps the formal name, website and jurisdiction", () => {
    const byCode = new Map(parsed.items.map((i) => [i.code, i]));
    expect(byCode.get("hsag00")).toMatchObject({ chamber: "house", name: "House Committee on Agriculture", url: "https://agriculture.house.gov/", parentCode: null });
    expect(byCode.get("hsag00")!.jurisdiction).toMatch(/\S/);
    expect(byCode.get("hsag15")).toEqual({ code: "hsag15", chamber: "house", name: "Forestry and Horticulture", parentCode: "hsag00", url: null, jurisdiction: null });
    expect(byCode.get("hlig09")).toMatchObject({ parentCode: "hlig00" });
    expect(byCode.get("slia00")).toMatchObject({ chamber: "senate", parentCode: null });
    expect(byCode.get("hlzs00")).toMatchObject({ chamber: "house" }); // HSZS
    expect(byCode.get("hlqj00")).toMatchObject({ chamber: "house", parentCode: null }); // HSQJ; Congress.gov gives its parent
    expect([...byCode.values()].filter((i) => i.chamber === "joint").map((i) => i.code).sort()).toEqual(["jcse00", "jsec00", "jslc00", "jspr00", "jstx00"]);
  });

  it("skips what it can't read and refuses a document that isn't a list", () => {
    const odd = parseLegislatorsCommittees([{ type: "house", thomas_id: "ZZJU", name: "J", subcommittees: [{ thomas_id: "1", name: "x" }, { thomas_id: "02", name: "Two" }] }, { type: "moon", thomas_id: "ZZMO", name: "M" }, { type: "house", thomas_id: "Z1", name: "N" }]);
    expect(odd.items.map((i) => i.code)).toEqual(["zzju00", "zzju02"]);
    expect(odd.skipped.map((s) => [s.at, s.reason])).toEqual([["[0].subcommittees[0]", "unreadable subcommittee"], ["[1]", "unknown type"], ["[2]", "unreadable thomas_id"]]);
    expect(() => parseLegislatorsCommittees({})).toThrow(/not an array/);
  });
});

describe("parseMembership on committee-membership-current.json", () => {
  const parsed = parseMembership(load("congress-legislators-committee-membership-current.json"));

  it("reads all 3,915 entries on 230 rosters (two empty), every roster a code Congress.gov lists", () => {
    expect(parsed.skipped).toEqual([]);
    expect(parsed.notes).toEqual([]);
    expect(parsed.items).toHaveLength(3915);
    expect(new Set(parsed.items.map((i) => i.bioguideId)).size).toBe(532);
    const rosters = new Set(Object.keys(load("congress-legislators-committee-membership-current.json") as object).map((k) => systemCodeForMembershipKey(k)!));
    expect(rosters.size).toBe(230);
    // SSCM39 and SSJU27 have no one on them: the two subcommittees Congress.gov only nests.
    expect([...rosters].filter((c) => !parsed.items.some((i) => i.committeeCode === c)).sort()).toEqual(["sscm39", "ssju27"]);
    const codes = congressGovCodes();
    expect([...rosters].filter((c) => !codes.has(c))).toEqual([]);
  });

  it("takes the side from the file's party, and normalizes the titles", () => {
    const count = (f: (i: (typeof parsed.items)[number]) => unknown) => {
      const m = new Map<string, number>();
      for (const i of parsed.items) m.set(String(f(i)), (m.get(String(f(i))) ?? 0) + 1);
      return Object.fromEntries([...m].sort());
    };
    expect(count((i) => i.side)).toEqual({ majority: 2173, minority: 1742 });
    expect(count((i) => i.title)).toEqual({ chair: 228, co_chair: 1, ex_officio: 118, null: 3300, ranking_member: 219, vice_chair: 49 });
    expect(parsed.items.every((i) => i.rank !== null && i.rank > 0)).toBe(true);
    expect(parsed.items.find((i) => i.committeeCode === "ssaf00" && i.rank === 1 && i.side === "majority")).toEqual({ committeeCode: "ssaf00", bioguideId: "B001236", side: "majority", rank: 1, title: "chair" });
  });

  it("puts King and Sanders on the minority side in the Senate, and Kiley on the majority side in the House", () => {
    const sides = (id: string) => [...new Set(parsed.items.filter((i) => i.bioguideId === id).map((i) => `${i.committeeCode.slice(0, 1)} ${i.side}`))];
    expect(sides("K000383")).toEqual(["s minority"]);
    expect(sides("S000033")).toEqual(["s minority"]);
    expect(sides("K000401")).toEqual(["h majority"]);
  });

  it("keeps an entry with an unknown title or side, noting what it left out; skips one it can't place", () => {
    const odd = parseMembership({
      ZZJU: [{ bioguide: "Q900001", party: "majority", rank: 1, title: "Dean" }, { bioguide: "Q900002", party: "both", rank: 0 }, { bioguide: "q1", party: "majority", rank: 1 }],
      ZZJU0: [{ bioguide: "Q900003", party: "majority", rank: 1 }],
      ZZJU01: "nope",
    });
    expect(odd.items).toEqual([
      { committeeCode: "zzju00", bioguideId: "Q900001", side: "majority", rank: 1, title: null },
      { committeeCode: "zzju00", bioguideId: "Q900002", side: null, rank: null, title: null },
    ]);
    expect(odd.notes.map((n) => [n.at, n.reason])).toEqual([["ZZJU[0]", "unknown title"], ["ZZJU[1]", "no majority or minority side"]]);
    expect(odd.skipped.map((n) => [n.at, n.reason])).toEqual([["ZZJU[2]", "no bioguide ID"], ["ZZJU0", "unreadable committee key"], ["ZZJU01", "roster not an array"]]);
    expect(() => parseMembership([])).toThrow(/not an object/);
    expect(systemCodeForMembershipKey("HSQJ")).toBe("hlqj00");
  });
});

describe("normalizeTitle", () => {
  it("folds the roster's spellings", () => {
    const cases: [string, string | null][] = [
      ["Chairman", "chair"], ["Chairwoman", "chair"], ["Chair", "chair"], [" chair ", "chair"],
      ["Vice Chairman", "vice_chair"], ["Vice Chairwoman", "vice_chair"], ["Vice Chair", "vice_chair"],
      ["Cochairman", "co_chair"], ["Co-Chair", "co_chair"],
      ["Ranking Member", "ranking_member"], ["Ex Officio", "ex_officio"], ["Ex-Officio", "ex_officio"],
      ["Dean", null], ["", null],
    ];
    expect(cases.map(([t]) => [t, normalizeTitle(t)])).toEqual(cases);
  });
});

describe("the committees step on the saved files", () => {
  /** Serves the saved files at the URLs the probe read them from; an offset the probe didn't read answers an empty page. */
  function fakeFetch(requested: string[]): typeof fetch {
    const files = new Map<string, string>([
      ["/v3/committee/119/house?0", "committee-119-house.json"],
      ["/v3/committee/119/house?136", "committee-119-house-offset-136.json"],
      ["/v3/committee/119/senate?0", "committee-119-senate.json"],
      ["/v3/committee/119/senate?91", "committee-119-senate-offset-91.json"],
      ["/v3/committee/119/joint?0", "committee-119-joint.json"],
    ]);
    return (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === congressLegislatorsFiles.committeesCurrent) return new Response(raw("congress-legislators-committees-current.json"));
      if (url.href === congressLegislatorsFiles.committeeMembershipCurrent) return new Response(raw("congress-legislators-committee-membership-current.json"));
      const key = `${url.pathname}?${url.searchParams.get("offset") ?? 0}`;
      requested.push(key);
      const file = files.get(key);
      if (file) return new Response(raw(file));
      return new Response(JSON.stringify({ committees: [], pagination: { count: 9 } }));
    }) as typeof fetch;
  }

  it("loads every committee and roster, records the lists' count mismatches, and maps every stored code", async () => {
    const db = await migratedDb();
    // Every member on the rosters, with a term covering the day (the live members and terms aren't fixtures).
    const ids = [...new Set(parseMembership(load("congress-legislators-committee-membership-current.json")).items.map((i) => i.bioguideId))];
    const values = (f: (id: string, n: number) => string) => ids.map(f).join(", ");
    await db.exec(`
      insert into members (bioguide_id, first_name, last_name, full_name) values ${values((id) => `('${id}', 'F', 'L', 'F L')`)};
      insert into terms (bioguide_id, chamber, start_date, end_date, state, district, party) values ${values((id, n) => `('${id}', 'house', '2025-01-03', '2027-01-03', 'ZZ', ${n + 1}, 'Democrat')`)};
    `);
    const requested: string[] = [];
    const ctx = {
      env: { congressGovApiKey: "test-key", databaseUrl: "x", contactUrl: "https://example.org" },
      sql: pgliteSql(db),
      budget: new RequestBudget(100),
      congressGov: {} as JobContext["congressGov"],
      guard: new RunGuard({ sizeBytes: async () => 0, sizeLimitBytes: 1 }),
      xmlThrottle: new Throttle(0),
      senateThrottle: new Throttle(0),
      changedTags: new Set<string>(),
      fetchFailures: [],
      summary: {} as Record<string, unknown>,
      now: () => new Date("2026-12-03T08:17:00Z"),
      fetchImpl: fakeFetch(requested),
      sleep: async () => {},
    } as unknown as JobContext;

    const result = await runCommittees(ctx);
    expect(ctx.summary.committees).not.toHaveProperty("error");
    expect(requested).toEqual([
      "/v3/committee/119/house?0", "/v3/committee/119/house?136",
      "/v3/committee/119/senate?0", "/v3/committee/119/senate?91",
      "/v3/committee/119/joint?0", "/v3/committee/119/joint?9",
    ]);
    expect(ctx.summary.committees).toMatchObject({
      requests: 6,
      skipped: { congressGov: 0, legislators: 0, membership: 0 },
      noted: { membership: 0 },
      lists: {
        house: { listed: 136, nestedOnly: 0, count: 137, pages: 2, duplicates: 1, skipped: 0 },
        senate: { listed: 91, nestedOnly: 4, count: 92, pages: 2, duplicates: 0, skipped: 0 },
        joint: { listed: 9, nestedOnly: 0, count: 9, pages: 2, duplicates: 0, skipped: 0 },
      },
      countMismatches: [{ chamber: "house", count: 137, listed: 136 }, { chamber: "senate", count: 92, listed: 91 }],
    });
    expect(result?.roster).toMatchObject({ written: true, entries: 3915, unknownMembers: 0, unknownCommittees: 0, notServing: 0 });
    expect(result?.onlyInLegislators).toEqual([]);
    expect(result?.onlyInCongressGov).toEqual(["hotl00", "hsfa06", "hsha06", "hzgo34", "jcpk00", "jcuc00", "jhje00", "jjec00", "ssap07", "ssga19"]);
    expect(result?.parentsDropped).toEqual([]);

    const one = async <T>(q: string) => (await db.query<T>(q)).rows[0]!;
    expect(await one("select count(*)::int as n, count(*) filter (where name_source = 'congress_gov')::int as cg, count(*) filter (where parent_code is null)::int as full from committee_congresses where congress = 119")).toEqual({ n: 240, cg: 240, full: 53 });
    expect(await one("select count(*)::int as n, count(distinct bioguide_id)::int as members, count(distinct committee_code)::int as committees from committee_members where congress = 119")).toEqual({ n: 3915, members: 532, committees: 228 });
    expect(await one("select committees, members, assignments from committee_snapshots where congress = 119")).toEqual({ committees: 228, members: 532, assignments: 3915 });
    const named = new Set((await db.query<{ code: string }>("select code from committee_congresses where congress = 119")).rows.map((r) => r.code));
    expect(STORED_DEC_2.filter((c) => !named.has(c))).toEqual([]);
    expect(await one("select parent_code, name from committee_congresses where congress = 119 and code = 'hlqj00'")).toEqual({ parent_code: "hsju00", name: "Select Subcommittee to Investigate the Remaining Questions Surrounding January 6, 2021" });
    expect(await one("select url, jurisdiction is not null as j from committees where code = 'hsju00'")).toEqual({ url: "https://judiciary.house.gov/", j: true });
  });
});

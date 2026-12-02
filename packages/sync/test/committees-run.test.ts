/**
 * The nightly committees step end to end against a migrated Postgres (PGlite): reads through a
 * fake Congress.gov and congress-legislators, writes through the real store and migration.
 *
 * These tests serve already-parsed data and pass parsers that hand it through, so each night's
 * sources are easy to change; test/committees-parse.test.ts runs the real parsers on the saved
 * files. Committee codes start zz (House) and zs (Senate) and members are Q9000xx, all fictional.
 */
import type { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { RequestBudget, RunStoppedError } from "../src/budget.js";
import type { CommitteeParsers, CommitteeTitle, CongressGovCommittee, LegislatorsCommittee, RosterEntry } from "../src/committees/parse.js";
import { COMMITTEES_TAG, committeeTags, MAX_COMMITTEE_TAGS, runCommittees } from "../src/committees/run.js";
import type { JobContext } from "../src/jobs/context.js";
import { goneChambers } from "../src/committees/store.js";
import { RunGuard } from "../src/guard.js";
import { nightlySectionErrors } from "../src/health.js";
import { Throttle } from "../src/http.js";
import { congressLegislatorsFiles } from "../src/sources/congress-legislators.js";
import { migratedDb } from "./pglite.js";
import { pgliteSql } from "./pglite-sql.js";

/** Hands the fake's already-parsed documents through. */
const passThrough: CommitteeParsers = {
  legislatorsCommittees: (doc) => ({ items: (doc as { items: LegislatorsCommittee[] }).items, skipped: [], notes: [] }),
  membership: (doc) => ({ items: (doc as { items: RosterEntry[] }).items, skipped: [], notes: [] }),
  congressGovList: (doc) => {
    const d = doc as { items: CongressGovCommittee[]; count: number | null };
    return { items: d.items, skipped: [], notes: [], count: d.count, entries: d.items.length };
  },
};

type Answer = unknown | Response;

/** The sources as they stand on a given night; tests change them between nights. */
class FakeSources {
  /** Congress.gov's lists by Congress and chamber; a missing list answers 404. */
  lists = new Map<string, CongressGovCommittee[]>();
  legislators: Answer = { items: [] };
  roster: Answer = { items: [] };
  /** Congress.gov answers this status for every request instead, when set. */
  congressGovStatus: number | null = null;
  requested: string[] = [];

  readonly fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    this.requested.push(url.pathname + url.search);
    const answer = (body: Answer) => (body instanceof Response ? body : new Response(JSON.stringify(body), { status: 200 }));
    if (url.href === congressLegislatorsFiles.committeesCurrent) return answer(this.legislators);
    if (url.href === congressLegislatorsFiles.committeeMembershipCurrent) return answer(this.roster);
    if (this.congressGovStatus !== null) return new Response("{}", { status: this.congressGovStatus });
    const m = /^\/v3\/committee\/(\d+)\/(house|senate|joint)$/.exec(url.pathname);
    const list = m ? this.lists.get(`${m[1]}/${m[2]}`) : undefined;
    if (!list) return new Response("{}", { status: 404 });
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 20);
    return answer({ items: list.slice(offset, offset + limit), count: list.length });
  }) as typeof fetch;
}

function context(db: PGlite, web: FakeSources, now: () => Date, budget = new RequestBudget(100)): JobContext {
  return {
    env: { congressGovApiKey: "test-key", databaseUrl: "x", contactUrl: "https://example.org" },
    sql: pgliteSql(db),
    budget,
    congressGov: {} as JobContext["congressGov"],
    guard: new RunGuard({ sizeBytes: async () => 0, sizeLimitBytes: 1 }),
    xmlThrottle: new Throttle(0),
    senateThrottle: new Throttle(0),
    changedTags: new Set(),
    fetchFailures: [],
    summary: {},
    now,
    fetchImpl: web.fetch,
    sleep: async () => {},
  };
}

const cg = (code: string, name: string, parentCode: string | null = null, chamber: "house" | "senate" | "joint" = "house"): CongressGovCommittee => ({
  code,
  chamber,
  name,
  type: parentCode ? "Subcommittee" : "Standing",
  parentCode,
  listed: true,
});
const leg = (code: string, name: string, parentCode: string | null = null, chamber: "house" | "senate" | "joint" = "house"): LegislatorsCommittee => ({
  code,
  chamber,
  name,
  parentCode,
  url: `https://example.test/${code}`,
  jurisdiction: parentCode ? null : `Jurisdiction of ${name}`,
});
const seat = (committeeCode: string, bioguideId: string, side: "majority" | "minority", rank: number | null, title: CommitteeTitle | null = null): RosterEntry => ({
  committeeCode,
  bioguideId,
  side,
  rank,
  title,
});

/** Members and their terms: Q900001-Q900004 serve in the 119th House; Q900005 in the Senate. */
async function seed(db: PGlite, extraTerms = ""): Promise<void> {
  await db.exec(`
    insert into members (bioguide_id, first_name, last_name, full_name) values
      ('Q900001', 'Avery', 'Example', 'Avery Example'), ('Q900002', 'Jordan', 'Sample', 'Jordan Sample'),
      ('Q900003', 'Casey', 'Placeholder', 'Casey Placeholder'), ('Q900004', 'Riley', 'Testcase', 'Riley Testcase'),
      ('Q900005', 'Morgan', 'Senator', 'Morgan Senator');
    insert into members (bioguide_id, first_name, last_name, full_name, is_stub) values ('Q900090', 'Stub', 'Only', 'Stub Only', true);
    insert into terms (bioguide_id, chamber, start_date, end_date, state, district, party) values
      ('Q900001', 'house', '2025-01-03', '2027-01-03', 'ZZ', 1, 'Republican'),
      ('Q900002', 'house', '2025-01-03', '2027-01-03', 'ZZ', 2, 'Democrat'),
      ('Q900003', 'house', '2025-01-03', '2027-01-03', 'ZY', 1, 'Republican'),
      ('Q900004', 'house', '2025-01-03', '2027-01-03', 'ZY', 2, 'Democrat'),
      ('Q900005', 'senate', '2025-01-03', '2031-01-03', 'ZX', null, 'Republican');
    ${extraTerms}
  `);
}

/** The 119th's committees in both sources, and a roster. */
function sources119(web: FakeSources, roster: RosterEntry[]): void {
  web.lists.set("119/house", [cg("zzju00", "Judiciary Committee"), cg("zzju01", "Courts Subcommittee", "zzju00")]);
  web.lists.set("119/senate", [cg("zsfi00", "Finance Committee", null, "senate")]);
  web.legislators = { items: [leg("zzju00", "House Committee on the Judiciary"), leg("zzju01", "Courts", "zzju00"), leg("zsfi00", "Senate Committee on Finance", null, "senate")] };
  web.roster = { items: roster };
}

const ROSTER_119 = [
  seat("zzju00", "Q900001", "majority", 1, "chair"),
  seat("zzju00", "Q900003", "majority", 2),
  seat("zzju00", "Q900002", "minority", 1, "ranking_member"),
  seat("zzju01", "Q900003", "majority", 1, "chair"),
  seat("zsfi00", "Q900005", "majority", 1, "chair"),
];

async function stints(db: PGlite, congress = 119): Promise<string[]> {
  const { rows } = await db.query<{ s: string }>(`
    select committee_code || ' ' || bioguide_id || ' ' || coalesce(side, '-') || ' ' || coalesce(rank::text, '-') || ' ' ||
           coalesce(title, '-') || ' ' || first_seen || '..' || last_seen as s
    from committee_members where congress = ${congress} order by committee_code, bioguide_id, first_seen`);
  return rows.map((r) => r.s);
}

async function snapshots(db: PGlite): Promise<string[]> {
  const { rows } = await db.query<{ s: string }>(`
    select congress || ' ' || read_on || ' ' || committees || '/' || members || '/' || assignments as s
    from committee_snapshots order by congress, read_on`);
  return rows.map((r) => r.s);
}

const at = (day: string) => () => new Date(`${day}T08:17:00Z`);

describe("the nightly committees step", () => {
  it("loads committees, names and the first roster, and tags what changed", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    const ctx = context(db, web, at("2026-12-03"));

    const result = await runCommittees(ctx, { parsers: passThrough });
    expect(result?.roster).toMatchObject({ written: true, gated: false, entries: 5, unknownMembers: 0, notServing: 0 });
    expect(await stints(db)).toEqual([
      "zsfi00 Q900005 majority 1 chair 2026-12-03..2026-12-03",
      "zzju00 Q900001 majority 1 chair 2026-12-03..2026-12-03",
      "zzju00 Q900002 minority 1 ranking_member 2026-12-03..2026-12-03",
      "zzju00 Q900003 majority 2 - 2026-12-03..2026-12-03",
      "zzju01 Q900003 majority 1 chair 2026-12-03..2026-12-03",
    ]);
    expect(await snapshots(db)).toEqual(["119 2026-12-03 3/4/5"]);

    const { rows: names } = await db.query(`select code, name, name_source, parent_code, type from committee_congresses where congress = 119 order by code`);
    expect(names).toEqual([
      { code: "zsfi00", name: "Finance Committee", name_source: "congress_gov", parent_code: null, type: "Standing" },
      { code: "zzju00", name: "Judiciary Committee", name_source: "congress_gov", parent_code: null, type: "Standing" },
      { code: "zzju01", name: "Courts Subcommittee", name_source: "congress_gov", parent_code: "zzju00", type: "Subcommittee" },
    ]);
    const { rows: current } = await db.query(`select code, chamber, name, url, jurisdiction, is_current from committees order by code`);
    expect(current).toEqual([
      { code: "zsfi00", chamber: "senate", name: "Finance Committee", url: "https://example.test/zsfi00", jurisdiction: "Jurisdiction of Senate Committee on Finance", is_current: true },
      { code: "zzju00", chamber: "house", name: "Judiciary Committee", url: "https://example.test/zzju00", jurisdiction: "Jurisdiction of House Committee on the Judiciary", is_current: true },
      { code: "zzju01", chamber: "house", name: "Courts Subcommittee", url: "https://example.test/zzju01", jurisdiction: null, is_current: true },
    ]);

    expect([...ctx.changedTags].sort()).toEqual([
      "committee:zsfi00", "committee:zzju00", "committee:zzju01", COMMITTEES_TAG,
      "member:Q900001", "member:Q900002", "member:Q900003", "member:Q900005",
    ]);
    // Five list requests from the run's budget: two a chamber (a page, then an empty one), and joint's 404 (not listed).
    expect(ctx.summary.committees).toMatchObject({ congress: 119, today: "2026-12-03", requests: 5, notListed: ["joint"], committees: 3, changedCommittees: 3, stints: { running: 5, started: 5, ended: 0 } });
    expect(web.requested.filter((p) => p.startsWith("/v3/committee/119/house"))).toEqual([
      "/v3/committee/119/house?limit=250&offset=0&format=json",
      "/v3/committee/119/house?limit=250&offset=2&format=json",
    ]);
  });

  it("moves last_seen on an unchanged night and sends only the committees tag; records leaving, joining, rejoining and rank changes as stints", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    await runCommittees(context(db, web, at("2026-12-03")), { parsers: passThrough });

    const unchanged = context(db, web, at("2026-12-04"));
    await runCommittees(unchanged, { parsers: passThrough });
    // The snapshot day and last_seen moved, so the committee pages are refreshed together.
    expect([...unchanged.changedTags]).toEqual([COMMITTEES_TAG]);
    expect(unchanged.summary.committees).toMatchObject({ stints: { running: 5, started: 0, ended: 0, changed: 0 }, changedCommittees: 0 });
    expect((await stints(db)).every((s) => s.endsWith("2026-12-03..2026-12-04"))).toBe(true);

    // Dec 5: Q900003 leaves Judiciary (staying on its subcommittee), Q900004 joins it, and Q900001 loses the chair (rank 3, no title).
    web.roster = {
      items: [
        seat("zzju00", "Q900001", "majority", 3),
        seat("zzju00", "Q900002", "minority", 1, "ranking_member"),
        seat("zzju00", "Q900004", "minority", 2),
        seat("zzju01", "Q900003", "majority", 1, "chair"),
        seat("zsfi00", "Q900005", "majority", 1, "chair"),
      ],
    };
    const changed = context(db, web, at("2026-12-05"));
    await runCommittees(changed, { parsers: passThrough });
    expect([...changed.changedTags].sort()).toEqual(["committee:zzju00", COMMITTEES_TAG, "member:Q900001", "member:Q900003", "member:Q900004"]);
    expect(changed.summary.committees).toMatchObject({ stints: { running: 5, started: 1, ended: 1, changed: 1 } });

    // Dec 6: Q900003 comes back to Judiciary: a new stint.
    web.roster = { items: [...(web.roster as { items: RosterEntry[] }).items, seat("zzju00", "Q900003", "majority", 2)] };
    await runCommittees(context(db, web, at("2026-12-06")), { parsers: passThrough });

    expect(await stints(db)).toEqual([
      "zsfi00 Q900005 majority 1 chair 2026-12-03..2026-12-06",
      "zzju00 Q900001 majority 3 - 2026-12-03..2026-12-06",
      "zzju00 Q900002 minority 1 ranking_member 2026-12-03..2026-12-06",
      "zzju00 Q900003 majority 2 - 2026-12-03..2026-12-04",
      "zzju00 Q900003 majority 2 - 2026-12-06..2026-12-06",
      "zzju00 Q900004 minority 2 - 2026-12-05..2026-12-06",
      "zzju01 Q900003 majority 1 chair 2026-12-03..2026-12-06",
    ]);
    expect(await snapshots(db)).toEqual(["119 2026-12-03 3/4/5", "119 2026-12-04 3/4/5", "119 2026-12-05 3/5/5", "119 2026-12-06 3/5/6"]);
  });

  it("skips and counts members the roster names that members doesn't hold, stubs included, and codes neither list has", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, [...ROSTER_119, seat("zzju00", "Q900099", "minority", 3), seat("zzju00", "Q900090", "minority", 4), seat("zzzz00", "Q900001", "majority", 1), ROSTER_119[0]!]);
    const ctx = context(db, web, at("2026-12-03"));
    await runCommittees(ctx, { parsers: passThrough });
    expect(ctx.summary.committees).toMatchObject({
      roster: { written: true, entries: 9, duplicates: 1, unknownMembers: 2, unknownMemberIds: ["Q900090", "Q900099"], unknownCommittees: 1, unknownCommitteeCodes: ["zzzz00"] },
      stints: { running: 5 },
    });
    expect(await stints(db)).toHaveLength(5);
  });

  it("leaves yesterday's data in place when a congress-legislators read fails, and carries on the next night as if the night had been skipped", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    await runCommittees(context(db, web, at("2026-12-03")), { parsers: passThrough });

    for (const fail of [
      () => (web.roster = new Response("oops", { status: 500 })),
      () => (web.legislators = new Response("not json", { status: 200 })),
    ]) {
      const keep = { roster: web.roster, legislators: web.legislators };
      fail();
      const ctx = context(db, web, at("2026-12-04"));
      await expect(runCommittees(ctx, { parsers: passThrough })).resolves.toBeNull();
      expect(ctx.summary.committees).toMatchObject({ congress: 119, error: expect.any(String) });
      expect(ctx.changedTags.size).toBe(0);
      Object.assign(web, keep);
    }
    expect(await snapshots(db)).toEqual(["119 2026-12-03 3/4/5"]);
    expect((await stints(db)).every((s) => s.endsWith("2026-12-03..2026-12-03"))).toBe(true);

    // A membership parser that throws part way writes nothing either.
    const broken = { ...passThrough, membership: () => { throw new Error("unexpected shape"); } };
    const ctx = context(db, web, at("2026-12-04"));
    await runCommittees(ctx, { parsers: broken });
    expect(ctx.summary.committees).toMatchObject({ error: "unexpected shape" });
    expect(await snapshots(db)).toEqual(["119 2026-12-03 3/4/5"]);

    // Dec 5 reads fine: every stint runs on from Dec 3.
    await runCommittees(context(db, web, at("2026-12-05")), { parsers: passThrough });
    expect((await stints(db)).every((s) => s.endsWith("2026-12-03..2026-12-05"))).toBe(true);
  });

  it("writes the roster with the stored names when Congress.gov's list fails, and takes its names again the next night", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    await runCommittees(context(db, web, at("2026-12-03")), { parsers: passThrough });

    // Dec 4: Congress.gov answers 500 to everything. congress-legislators adds a new subcommittee,
    // zzju05, and Q900004 joins it; it also renames Courts (a name Congress.gov holds).
    web.congressGovStatus = 500;
    web.legislators = { items: [...(web.legislators as { items: LegislatorsCommittee[] }).items.filter((l) => l.code !== "zzju01"), leg("zzju01", "Courts and IP", "zzju00"), leg("zzju05", "Oversight", "zzju00")] };
    web.roster = { items: [...ROSTER_119, seat("zzju05", "Q900004", "minority", 1)] };
    const ctx = context(db, web, at("2026-12-04"));
    const result = await runCommittees(ctx, { parsers: passThrough });
    expect(result?.roster).toMatchObject({ written: true, unknownCommittees: 0 });
    expect(ctx.summary.committees).toMatchObject({ namesFrom: "stored", congressGovError: expect.stringContaining("500"), stints: { running: 6, started: 1 } });
    expect(ctx.summary.committees).not.toHaveProperty("error");
    expect(await snapshots(db)).toEqual(["119 2026-12-03 3/4/5", "119 2026-12-04 4/5/6"]);
    expect(await stints(db)).toContain("zzju05 Q900004 minority 1 - 2026-12-04..2026-12-04");

    // Congress.gov's stored names and types stand; the new code takes congress-legislators' name;
    // nothing is marked as no longer current.
    const names = async () => (await db.query(`select code, name, name_source, type from committee_congresses where congress = 119 order by code`)).rows;
    expect(await names()).toEqual([
      { code: "zsfi00", name: "Finance Committee", name_source: "congress_gov", type: "Standing" },
      { code: "zzju00", name: "Judiciary Committee", name_source: "congress_gov", type: "Standing" },
      { code: "zzju01", name: "Courts Subcommittee", name_source: "congress_gov", type: "Subcommittee" },
      { code: "zzju05", name: "Oversight", name_source: "congress_legislators", type: null },
    ]);
    expect((await db.query(`select count(*)::int as n from committees where not is_current`)).rows).toEqual([{ n: 0 }]);

    // Dec 5: Congress.gov answers, listing zzju05 under its own name.
    web.congressGovStatus = null;
    web.lists.set("119/house", [cg("zzju00", "Judiciary Committee"), cg("zzju01", "Courts Subcommittee", "zzju00"), cg("zzju05", "Oversight Subcommittee", "zzju00")]);
    const next = context(db, web, at("2026-12-05"));
    await runCommittees(next, { parsers: passThrough });
    expect(next.summary.committees).toMatchObject({ namesFrom: "congress_gov" });
    expect(next.summary.committees).not.toHaveProperty("congressGovError");
    expect((await names()).find((r) => (r as { code: string }).code === "zzju05")).toEqual({ code: "zzju05", name: "Oversight Subcommittee", name_source: "congress_gov", type: "Subcommittee" });

    // A Congress.gov list of the wrong shape counts the same way.
    const broken = { ...passThrough, congressGovList: () => { throw new Error("unexpected shape"); } };
    const odd = context(db, web, at("2026-12-06"));
    await runCommittees(odd, { parsers: broken });
    expect(odd.summary.committees).toMatchObject({ congressGovError: "unexpected shape", namesFrom: "stored", roster: { written: true } });
  });

  it("doesn't bring back a committee that has ended on a night Congress.gov's list fails", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    await runCommittees(context(db, web, at("2026-12-03")), { parsers: passThrough });

    // Dec 4: Courts (zzju01) is gone from both sources and the roster, so it's no longer current.
    web.lists.set("119/house", [cg("zzju00", "Judiciary Committee")]);
    web.legislators = { items: (web.legislators as { items: LegislatorsCommittee[] }).items.filter((l) => l.code !== "zzju01") };
    web.roster = { items: ROSTER_119.filter((s) => s.committeeCode !== "zzju01") };
    const ended = context(db, web, at("2026-12-04"));
    await runCommittees(ended, { parsers: passThrough });
    expect(ended.summary.committees).toMatchObject({ noLongerCurrent: ["zzju01"] });
    const current = async () => (await db.query(`select code, is_current from committees order by code`)).rows;
    const after4 = await current();
    expect(after4).toContainEqual({ code: "zzju01", is_current: false });

    // Dec 5: Congress.gov answers 500. Its stored names stand in, but only for committees still
    // current: Courts' stored 119th name doesn't bring it back.
    web.congressGovStatus = 500;
    const fallback = context(db, web, at("2026-12-05"));
    await runCommittees(fallback, { parsers: passThrough });
    expect(fallback.summary.committees).toMatchObject({ namesFrom: "stored", committees: 2, changedCommittees: 0, roster: { written: true, unknownCommittees: 0 } });
    expect(await current()).toEqual(after4);
    // Its name for the 119th is kept, for the pages of its past stints.
    expect((await db.query(`select name from committee_congresses where congress = 119 and code = 'zzju01'`)).rows).toEqual([{ name: "Courts Subcommittee" }]);
  });

  it("counts a first-page 404 as a failure for a list Congress.gov has given before, but not for one it doesn't have yet", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    // Dec 3: the joint list answers 404 and no joint names are stored: not listed yet, no error.
    const first = context(db, web, at("2026-12-03"));
    await runCommittees(first, { parsers: passThrough });
    expect(first.summary.committees).toMatchObject({ namesFrom: "congress_gov", notListed: ["joint"] });
    expect(first.summary.committees).not.toHaveProperty("congressGovError");

    // Dec 4: the House list answers 404 too. Its names are stored, so that's a failure: the stored
    // names stand, nothing is marked as no longer current, and the health check hears of it.
    web.lists.delete("119/house");
    const ctx = context(db, web, at("2026-12-04"));
    await runCommittees(ctx, { parsers: passThrough });
    const summary = ctx.summary.committees as Record<string, unknown>;
    expect(summary).toMatchObject({
      namesFrom: "stored",
      notListed: ["house", "joint"],
      congressGovError: "Congress.gov answered 404 for the house committee list of Congress 119, whose names are stored",
      noLongerCurrent: [],
      roster: { written: true, unknownCommittees: 0 },
    });
    expect((await db.query(`select count(*)::int as n from committees where not is_current`)).rows).toEqual([{ n: 0 }]);
    expect((await db.query(`select code, name_source from committee_congresses where congress = 119 order by code`)).rows).toEqual([
      { code: "zsfi00", name_source: "congress_gov" },
      { code: "zzju00", name_source: "congress_gov" },
      { code: "zzju01", name_source: "congress_gov" },
    ]);
    expect(nightlySectionErrors({ committees: summary })).toEqual([
      "committees: Congress.gov's list failed, stored names kept (Congress.gov answered 404 for the house committee list of Congress 119, whose names are stored)",
    ]);
  });

  it("ends a committee its chamber's list drops when every list is read, and ends nothing on a night a list fails", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    web.lists.set("119/joint", [cg("zjec00", "Joint Economic Committee", null, "joint")]);
    await runCommittees(context(db, web, at("2026-12-03")), { parsers: passThrough });
    const current = async () => (await db.query(`select code from committees where is_current order by code`)).rows.map((r) => (r as { code: string }).code);
    expect(await current()).toEqual(["zjec00", "zsfi00", "zzju00", "zzju01"]);

    // Dec 4: Congress.gov answers 500 and congress-legislators drops Finance: no list read, nothing ends.
    web.congressGovStatus = 500;
    web.legislators = { items: (web.legislators as { items: LegislatorsCommittee[] }).items.filter((l) => l.code !== "zsfi00") };
    web.roster = { items: ROSTER_119.filter((s) => s.committeeCode !== "zsfi00") };
    const failed = context(db, web, at("2026-12-04"));
    await runCommittees(failed, { parsers: passThrough });
    expect(failed.summary.committees).toMatchObject({ namesFrom: "stored", noLongerCurrent: [] });
    expect(await current()).toEqual(["zjec00", "zsfi00", "zzju00", "zzju01"]);

    // Dec 5: the Senate list answers 404 though its names are stored: a failure too, nothing ends.
    web.congressGovStatus = null;
    web.lists.delete("119/senate");
    const missing = context(db, web, at("2026-12-05"));
    await runCommittees(missing, { parsers: passThrough });
    expect(missing.summary.committees).toMatchObject({ namesFrom: "stored", congressGovError: expect.stringContaining("404"), noLongerCurrent: [] });
    expect(await current()).toEqual(["zjec00", "zsfi00", "zzju00", "zzju01"]);

    // Dec 6: all three lists are read, and the Senate's no longer has Finance: it ends, and only it.
    web.lists.set("119/senate", [cg("zsag00", "Agriculture Committee", null, "senate")]);
    const read = context(db, web, at("2026-12-06"));
    await runCommittees(read, { parsers: passThrough });
    expect(read.summary.committees).toMatchObject({ namesFrom: "congress_gov", noLongerCurrent: ["zsfi00"] });
    expect(await current()).toEqual(["zjec00", "zsag00", "zzju00", "zzju01"]);
  });

  it("records a source file of the wrong shape as the night's error, and writes nothing", async () => {
    const db = await migratedDb();
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    const ctx = context(db, web, at("2026-12-03"));
    // The fake serves pre-parsed documents; the real parsers find committees-current.json isn't an array.
    await expect(runCommittees(ctx)).resolves.toBeNull();
    expect((ctx.summary.committees as { error: string }).error).toMatch(/committees-current.json: not an array/);
    expect(await db.query("select count(*)::int as n from committee_congresses")).toMatchObject({ rows: [{ n: 0 }] });
  });

  it("passes on a clean stop when the run's request budget is spent", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    const ctx = context(db, web, at("2026-12-03"), new RequestBudget(1));
    await expect(runCommittees(ctx, { parsers: passThrough })).rejects.toBeInstanceOf(RunStoppedError);
    expect(ctx.summary.committees).toMatchObject({ error: expect.any(String) });
    expect(await snapshots(db)).toEqual([]);
  });

  it("undoes an earlier run's view of the same day when the file changed in between", async () => {
    const db = await migratedDb();
    await seed(db);
    const web = new FakeSources();
    sources119(web, ROSTER_119);
    await runCommittees(context(db, web, at("2026-12-03")), { parsers: passThrough });
    web.roster = { items: [...ROSTER_119, seat("zzju00", "Q900004", "minority", 2)] };
    await runCommittees(context(db, web, at("2026-12-04")), { parsers: passThrough });
    // Run again on Dec 4 with Q900001 and the newcomer Q900004 gone.
    web.roster = { items: ROSTER_119.slice(1) };
    await runCommittees(context(db, web, () => new Date("2026-12-04T20:00:00Z")), { parsers: passThrough });
    expect(await stints(db)).toEqual([
      "zsfi00 Q900005 majority 1 chair 2026-12-03..2026-12-04",
      "zzju00 Q900001 majority 1 chair 2026-12-03..2026-12-03",
      "zzju00 Q900002 minority 1 ranking_member 2026-12-03..2026-12-04",
      "zzju00 Q900003 majority 2 - 2026-12-03..2026-12-04",
      "zzju01 Q900003 majority 1 chair 2026-12-03..2026-12-04",
    ]);
    expect(await snapshots(db)).toEqual(["119 2026-12-03 3/4/5", "119 2026-12-04 3/3/4"]);

    // A third run on Dec 4 lists Q900001 again: the stint the second run ended carries on (one
    // stint, Dec 3..Dec 4), rather than a second stint starting Dec 4.
    web.roster = { items: ROSTER_119 };
    const ctx = context(db, web, () => new Date("2026-12-04T22:00:00Z"));
    await runCommittees(ctx, { parsers: passThrough });
    expect(await stints(db)).toEqual([
      "zsfi00 Q900005 majority 1 chair 2026-12-03..2026-12-04",
      "zzju00 Q900001 majority 1 chair 2026-12-03..2026-12-04",
      "zzju00 Q900002 minority 1 ranking_member 2026-12-03..2026-12-04",
      "zzju00 Q900003 majority 2 - 2026-12-03..2026-12-04",
      "zzju01 Q900003 majority 1 chair 2026-12-03..2026-12-04",
    ]);
    expect(ctx.summary.committees).toMatchObject({ stints: { resumed: 1, started: 0, running: 5 } });
    expect(await snapshots(db)).toEqual(["119 2026-12-03 3/4/5", "119 2026-12-04 3/4/5"]);
  });

  it("switches to the 120th: closes the 119th on January 2, waits out a stale file, then starts the 120th from the updated one", async () => {
    const db = await migratedDb();
    // Q900001 leaves at the end of the 119th; Q900002 is re-elected; Q900006 is new in the 120th.
    await seed(db, `
      insert into members (bioguide_id, first_name, last_name, full_name) values ('Q900006', 'Quinn', 'Newcomer', 'Quinn Newcomer');
      insert into terms (bioguide_id, chamber, start_date, end_date, state, district, party) values
        ('Q900002', 'house', '2027-01-03', '2029-01-03', 'ZZ', 2, 'Democrat'),
        ('Q900003', 'house', '2027-01-03', '2029-01-03', 'ZY', 1, 'Republican'),
        ('Q900006', 'house', '2027-01-03', '2029-01-03', 'ZZ', 1, 'Republican');`);
    const web = new FakeSources();
    const stale = [seat("zzju00", "Q900001", "majority", 1, "chair"), seat("zzju00", "Q900003", "majority", 2), seat("zzju00", "Q900002", "minority", 1, "ranking_member")];
    sources119(web, stale);
    await runCommittees(context(db, web, at("2026-12-31")), { parsers: passThrough });

    const outcomes: Record<string, unknown> = {};
    const currentOn: Record<string, unknown> = {};
    for (let day = Date.parse("2027-01-01T08:17:00Z"); day <= Date.parse("2027-02-15T08:17:00Z"); day += 86_400_000) {
      const date = new Date(day);
      const iso = date.toISOString().slice(0, 10);
      // Congress.gov lists the 120th's committees from January 10 (renaming Judiciary's subcommittee).
      if (iso === "2027-01-10") {
        web.lists.set("120/house", [cg("zzju00", "Judiciary Committee"), cg("zzju02", "Immigration Subcommittee", "zzju00")]);
      }
      // Congress.gov lists the 120th's Senate committees from February 10, without Finance.
      if (iso === "2027-02-10") web.lists.set("120/senate", [cg("zsag00", "Agriculture Committee", null, "senate")]);
      // congress-legislators publishes the 120th's rosters on February 1.
      if (iso === "2027-02-01") {
        web.legislators = { items: [leg("zzju00", "House Committee on the Judiciary"), leg("zzju02", "Immigration", "zzju00"), leg("zzhm00", "House Committee on Homeland Security")] };
        web.roster = {
          items: [seat("zzju00", "Q900003", "majority", 1, "chair"), seat("zzju00", "Q900006", "majority", 2), seat("zzju00", "Q900002", "minority", 1, "ranking_member"), seat("zzju02", "Q900006", "majority", 1, "chair"), seat("zzhm00", "Q900002", "minority", 1)],
        };
      }
      const ctx = context(db, web, () => date);
      await runCommittees(ctx, { parsers: passThrough });
      const summary = ctx.summary.committees as { congress: number; roster?: { written: boolean; reason?: string; notServing: number } };
      outcomes[iso] = [summary.congress, summary.roster?.written, summary.roster?.reason ?? null, summary.roster?.notServing];
      if (["2027-01-09", "2027-01-15", "2027-02-09", "2027-02-10"].includes(iso)) {
        currentOn[iso] = (await db.query(`select code from committees where is_current order by code`)).rows.map((r) => (r as { code: string }).code);
      }
    }

    expect(outcomes["2027-01-01"]).toEqual([119, true, null, 0]);
    expect(outcomes["2027-01-02"]).toEqual([119, true, null, 0]);
    // Q900001's term ended on January 3, so the stale file can't be the 120th's roster.
    expect(outcomes["2027-01-03"]).toEqual([120, false, "roster_not_published", 1]);
    expect(outcomes["2027-01-31"]).toEqual([120, false, "roster_not_published", 1]);
    expect(outcomes["2027-02-01"]).toEqual([120, true, null, 0]);
    expect(outcomes["2027-02-15"]).toEqual([120, true, null, 0]);
    // Nothing is listed for the 120th yet on January 9, so nothing ends. Once the House list is read
    // (January 10), the House subcommittee it no longer has ends; the Senate's committee stays
    // current until the Senate list is read too (February 10), and only then ends.
    expect(currentOn["2027-01-09"]).toEqual(["zsfi00", "zzju00", "zzju01"]);
    expect(currentOn["2027-01-15"]).toEqual(["zsfi00", "zzju00", "zzju02"]);
    expect(currentOn["2027-02-09"]).toEqual(["zsfi00", "zzhm00", "zzju00", "zzju02"]);
    expect(currentOn["2027-02-10"]).toEqual(["zsag00", "zzhm00", "zzju00", "zzju02"]);

    // The 119th: last seen on January 2, untouched since.
    expect(await stints(db, 119)).toEqual([
      "zzju00 Q900001 majority 1 chair 2026-12-31..2027-01-02",
      "zzju00 Q900002 minority 1 ranking_member 2026-12-31..2027-01-02",
      "zzju00 Q900003 majority 2 - 2026-12-31..2027-01-02",
    ]);
    // The 120th: from the first roster congress-legislators published.
    expect(await stints(db, 120)).toEqual([
      "zzhm00 Q900002 minority 1 - 2027-02-01..2027-02-15",
      "zzju00 Q900002 minority 1 ranking_member 2027-02-01..2027-02-15",
      "zzju00 Q900003 majority 1 chair 2027-02-01..2027-02-15",
      "zzju00 Q900006 majority 2 - 2027-02-01..2027-02-15",
      "zzju02 Q900006 majority 1 chair 2027-02-01..2027-02-15",
    ]);
    const snaps = await snapshots(db);
    expect(snaps.filter((s) => s.startsWith("119 "))).toEqual(["119 2026-12-31 1/3/3", "119 2027-01-01 1/3/3", "119 2027-01-02 1/3/3"]);
    expect(snaps.filter((s) => s.startsWith("120 "))).toHaveLength(15);
    expect(snaps.find((s) => s.startsWith("120 "))).toBe("120 2027-02-01 3/3/5");

    // Names: the 119th's kept; the 120th's from Congress.gov once it lists them (January 10), and
    // from congress-legislators only for what Congress.gov lacks, once its roster is accepted.
    const { rows: names } = await db.query(`select congress, code, name, name_source from committee_congresses order by congress, code`);
    expect(names).toEqual([
      { congress: 119, code: "zsfi00", name: "Finance Committee", name_source: "congress_gov" },
      { congress: 119, code: "zzju00", name: "Judiciary Committee", name_source: "congress_gov" },
      { congress: 119, code: "zzju01", name: "Courts Subcommittee", name_source: "congress_gov" },
      { congress: 120, code: "zsag00", name: "Agriculture Committee", name_source: "congress_gov" },
      { congress: 120, code: "zzhm00", name: "House Committee on Homeland Security", name_source: "congress_legislators" },
      { congress: 120, code: "zzju00", name: "Judiciary Committee", name_source: "congress_gov" },
      { congress: 120, code: "zzju02", name: "Immigration Subcommittee", name_source: "congress_gov" },
    ]);
    const { rows: current } = await db.query(`select code, is_current from committees order by code`);
    expect(current).toEqual([
      { code: "zsag00", is_current: true },
      { code: "zsfi00", is_current: false },
      { code: "zzhm00", is_current: true },
      { code: "zzju00", is_current: true },
      { code: "zzju01", is_current: false },
      { code: "zzju02", is_current: true },
    ]);
  });
});

describe("the new-Congress gate in the store", () => {
  /** Q900001 left with the 119th; Q900002 and Q900003 were re-elected; Q900004 left mid-January. */
  const terms120 = `
    insert into terms (bioguide_id, chamber, start_date, end_date, state, district, party) values
      ('Q900002', 'house', '2027-01-03', '2029-01-03', 'ZZ', 2, 'Democrat'),
      ('Q900003', 'house', '2027-01-03', '2029-01-03', 'ZY', 1, 'Republican'),
      ('Q900004', 'house', '2027-01-03', '2027-01-20', 'ZY', 2, 'Democrat');`;

  async function setUp(roster: RosterEntry[]) {
    const db = await migratedDb();
    await seed(db, terms120);
    const web = new FakeSources();
    sources119(web, roster);
    // The 119th has a roster, so the 120th's first one is gated.
    await runCommittees(context(db, web, at("2026-12-31")), { parsers: passThrough });
    web.lists.set("120/house", [cg("zzju00", "Judiciary Committee"), cg("zzju01", "Courts Subcommittee", "zzju00")]);
    return { db, web };
  }
  const night = async (db: PGlite, web: FakeSources, day: string) => {
    const ctx = context(db, web, at(day));
    await runCommittees(ctx, { parsers: passThrough });
    return ctx.summary.committees as { roster: Record<string, unknown> };
  };

  it("leaves the committees of chambers Congress.gov doesn't list yet current while the roster is held", async () => {
    // A stale file (Q900001 left with the 119th), and only the House listed for the 120th.
    const { db, web } = await setUp([seat("zzju00", "Q900001", "majority", 1, "chair"), seat("zsfi00", "Q900005", "majority", 1, "chair")]);
    web.lists.set("120/house", [cg("zzju00", "Judiciary Committee")]);
    const s = await night(db, web, "2027-01-12");
    expect(s.roster).toMatchObject({ written: false, reason: "roster_not_published" });
    expect(s).toMatchObject({ notListed: ["senate", "joint"], noLongerCurrent: ["zzju01"] });
    const { rows } = await db.query(`select code, is_current from committees order by code`);
    // The Senate isn't listed for the 120th yet, so Finance stays current; the House list was read
    // and no longer has Courts, so it ends.
    expect(rows).toEqual([
      { code: "zsfi00", is_current: true },
      { code: "zzju00", is_current: true },
      { code: "zzju01", is_current: false },
    ]);
  });

  it("isn't held by a member who left mid-Congress: they're skipped and counted", async () => {
    // A current 120th file that still lists Q900004, whose term ended January 20.
    const { db, web } = await setUp([seat("zzju00", "Q900003", "majority", 1, "chair"), seat("zzju00", "Q900002", "minority", 1), seat("zzju01", "Q900004", "minority", 1)]);
    const s = await night(db, web, "2027-01-25");
    expect(s.roster).toMatchObject({ written: true, gated: true, notServing: 1, notServingIds: ["Q900004"], endedAtChangeover: 0 });
    expect(s.roster).not.toHaveProperty("warning");
    expect(await stints(db, 120)).toEqual(["zzju00 Q900002 minority 1 - 2027-01-25..2027-01-25", "zzju00 Q900003 majority 1 chair 2027-01-25..2027-01-25"]);
  });

  it("holds a stale file until March 1, then writes it without the members who left, with a warning", async () => {
    const { db, web } = await setUp([seat("zzju00", "Q900001", "majority", 1, "chair"), seat("zzju00", "Q900003", "majority", 2), seat("zzju00", "Q900002", "minority", 1)]);
    expect((await night(db, web, "2027-02-28")).roster).toMatchObject({ written: false, reason: "roster_not_published", endedAtChangeover: 1, endedAtChangeoverIds: ["Q900001"] });
    expect(await stints(db, 120)).toEqual([]);

    const march = await night(db, web, "2027-03-01");
    expect(march.roster).toMatchObject({ written: true, gated: false, warning: "gate_cutoff_passed", notServing: 1, endedAtChangeover: 1 });
    expect(await stints(db, 120)).toEqual(["zzju00 Q900002 minority 1 - 2027-03-01..2027-03-01", "zzju00 Q900003 majority 2 - 2027-03-01..2027-03-01"]);
    // The next night is an ordinary one: no gate, no warning.
    const after = await night(db, web, "2027-03-02");
    expect(after.roster).toMatchObject({ written: true, gated: false, endedAtChangeover: 1 });
    expect(after.roster).not.toHaveProperty("warning");
    // The health check still reports it, every night until the file drops Q900001.
    const reported = ["committees: congress-legislators' file still names 1 member who left at the changeover; the roster was written without them"];
    expect(nightlySectionErrors({ committees: march })).toEqual(reported);
    expect(nightlySectionErrors({ committees: after })).toEqual(reported);
    web.roster = { items: [seat("zzju00", "Q900003", "majority", 1, "chair"), seat("zzju00", "Q900002", "minority", 1)] };
    const updated = await night(db, web, "2027-03-03");
    expect(updated.roster).toMatchObject({ written: true, endedAtChangeover: 0 });
    expect(nightlySectionErrors({ committees: updated })).toEqual([]);
  });
});

describe("committee cache tags", () => {
  it("sends nothing when nothing was written, `committees` alone for an unchanged roster, and swaps member tags for `members` past the cap", () => {
    expect(committeeTags({ changedCommittees: [], rosterChangedCommittees: [], rosterChangedMembers: [] })).toEqual([]);
    expect(committeeTags({ changedCommittees: [], rosterChangedCommittees: [], rosterChangedMembers: [], roster: { written: false } })).toEqual([]);
    expect(committeeTags({ changedCommittees: [], rosterChangedCommittees: [], rosterChangedMembers: [], roster: { written: true } })).toEqual([COMMITTEES_TAG]);
    expect(committeeTags({ changedCommittees: ["zzju00"], rosterChangedCommittees: [], rosterChangedMembers: [] })).toEqual([COMMITTEES_TAG, "committee:zzju00"]);
    const members = Array.from({ length: MAX_COMMITTEE_TAGS }, (_, i) => `Q${String(i).padStart(6, "0")}`);
    const tags = committeeTags({ changedCommittees: [], rosterChangedCommittees: ["zzju00", "zzju01"], rosterChangedMembers: members });
    expect(tags).toEqual([COMMITTEES_TAG, "committee:zzju00", "committee:zzju01", "members"]);
  });
});

describe("goneChambers", () => {
  it("is the chambers Congress.gov listed a committee for tonight, and none on a night its lists failed", () => {
    expect(goneChambers(null)).toEqual([]);
    expect(goneChambers([])).toEqual([]);
    expect(goneChambers([cg("zzju00", "Judiciary"), cg("zzju01", "Courts", "zzju00"), cg("zsfi00", "Finance", null, "senate")])).toEqual(["house", "senate"]);
    // A subcommittee only nested under its committee doesn't make a list on its own.
    expect(goneChambers([{ ...cg("zjec01", "Nested", "zjec00", "joint"), listed: false }])).toEqual([]);
  });
});

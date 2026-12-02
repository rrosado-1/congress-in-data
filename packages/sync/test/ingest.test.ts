/**
 * The House walk over a year directory: where a session ends, gaps in the middle, ID conflicts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyProbe } from "../src/jobs/check.js";
import { GAP_RETRIES_INCREMENTAL, nightlyGapRetries, retryQuarantined, syncRecentVotes } from "../src/jobs/votes.js";
import { parseSenateVoteMenu } from "../src/sources/senate.js";
import { crossCheckHouseSession, listHouseVotes } from "../src/votes/crosscheck.js";
import { describeMaintenanceError, MAINTENANCE_STATEMENTS } from "../src/jobs/maintenance.js";
import { houseRollCallUrl } from "../src/sources/house-clerk.js";
import { HOUSE_END_AFTER_MISSING_COMPLETE, ingestHouseSession, ingestHouseYear } from "../src/votes/ingest.js";
import type { MemberIndex } from "../src/votes/build.js";
import { FakeDb, FakeWeb, fakeContext } from "./fake-db.js";

const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8");
const ROLL_100 = fixture("house-clerk/2026-roll100.xml");
const ERROR_PAGE = fixture("house-clerk/missing.xml");
/** The 2026 roll 100 fixture, renumbered. */
const roll = (n: number) => ROLL_100.replace("<rollcall-num>100</rollcall-num>", `<rollcall-num>${n}</rollcall-num>`);

function indexFromFixture(): MemberIndex {
  const periods = new Map<string, { start: string; end: string | null; party: string; caucus: string | null }[]>();
  for (const [, id, party] of ROLL_100.matchAll(/name-id="([A-Z]\d{6})" [^>]*party="([A-Z])"/g)) {
    periods.set(id!, [{ start: "2025-01-03", end: "2027-01-03", party: party === "D" ? "Democrat" : party === "R" ? "Republican" : "Independent", caucus: null }]);
  }
  return { periods, byLis: new Map() };
}

/** Rolls that exist in 2026, by number; every other number answers with the Clerk's error page. */
function clerk(existing: number[], extra: Record<string, { status: number; body: string }> = {}, upTo = 40): FakeWeb {
  const pages: Record<string, string | { status: number; body: string }> = {};
  for (let n = 1; n <= upTo; n++) pages[houseRollCallUrl(2026, n)] = existing.includes(n) ? roll(n) : ERROR_PAGE;
  return new FakeWeb({ ...pages, ...extra });
}

const NOW = new Date("2027-02-01T15:00:00Z");

describe("House year walk", () => {
  it("a finished year: walks past a gap of three missing rolls, and lists the gap in the run summary", async () => {
    const db = new FakeDb();
    const web = clerk([1, 2, 6, 7]);
    const ctx = fakeContext(db, web, NOW);
    const stats = await ingestHouseSession(ctx, indexFromFixture(), 119, 2, { skip: new Set(), complete: true });
    expect(stats.published).toBe(4);
    expect([...db.votes.keys()].sort()).toEqual(["h-119-2-1", "h-119-2-2", "h-119-2-6", "h-119-2-7"]);
    expect(stats.skipped).toEqual([3, 4, 5].map((n) => houseRollCallUrl(2026, n)));
    expect(stats.missing).toBe(3);
    expect(stats.lastRoll).toBe(7);
    expect(web.requested).toHaveLength(7 + HOUSE_END_AFTER_MISSING_COMPLETE);
    expect(ctx.summary.skipped_files).toEqual([3, 4, 5].map((n) => houseRollCallUrl(2026, n)));
    expect(ctx.summary.skipped_count).toBe(3);
    expect(ctx.fetchFailures).toEqual([]);
  });

  it("the year in progress: three misses end the walk, but never before the highest roll already stored", async () => {
    const db = new FakeDb();
    const web = clerk([1, 2, 6, 7, 8]);
    const ctx = fakeContext(db, web, NOW);
    // 6 and 7 are stored already: the walk can't end at 3-5.
    const stats = await ingestHouseSession(ctx, indexFromFixture(), 119, 2, { skip: new Set([6, 7]), complete: false });
    expect([...db.votes.keys()].sort()).toEqual(["h-119-2-1", "h-119-2-2", "h-119-2-8"]);
    expect(stats.skipped).toEqual([3, 4, 5].map((n) => houseRollCallUrl(2026, n)));
    expect(web.requested).toEqual([1, 2, 3, 4, 5, 8, 9, 10, 11].map((n) => houseRollCallUrl(2026, n)));
  });

  it("a server error in the middle of the numbering is a gap: listed as skipped, and still a failure for this run", async () => {
    const web = clerk([1, 3, 4], { [houseRollCallUrl(2026, 2)]: { status: 503, body: "busy" } });
    const ctx = fakeContext(new FakeDb(), web, NOW);
    const stats = await ingestHouseYear(ctx, indexFromFixture(), 2026);
    expect(stats.skipped).toEqual([houseRollCallUrl(2026, 2)]);
    expect(ctx.fetchFailures).toEqual([houseRollCallUrl(2026, 2)]);
    expect(ctx.summary.skipped_files).toEqual([houseRollCallUrl(2026, 2)]);
  });

  it("an empty new year: three 'Error sanitizing' pages mean no votes yet, not a failure", async () => {
    const ctx = fakeContext(new FakeDb(), clerk([]), NOW);
    const stats = await ingestHouseYear(ctx, indexFromFixture(), 2026);
    expect(stats).toMatchObject({ empty: true, missing: 0, failed: 0, lastRoll: 0, skipped: [] });
    expect(ctx.fetchFailures).toEqual([]);
  });

  it("server errors where the numbering ends aren't failures once the year has votes, but are listed", async () => {
    const down = { status: 500, body: "error" };
    const web = clerk([1, 2], { [houseRollCallUrl(2026, 3)]: down, [houseRollCallUrl(2026, 4)]: down });
    const ctx = fakeContext(new FakeDb(), web, NOW);
    const stats = await ingestHouseYear(ctx, indexFromFixture(), 2026);
    expect(stats.failed).toBe(0);
    expect(ctx.fetchFailures).toEqual([]);
    expect(stats.endedOnErrors).toEqual([3, 4].map((n) => houseRollCallUrl(2026, n)));
    expect(ctx.summary.house_ended_on_errors).toEqual(stats.endedOnErrors);
  });

  it("refuses a file that claims a roll call ID already stored from another file", async () => {
    const db = new FakeDb();
    db.addVote({ id: "h-119-2-1", chamber: "house", congress: 119, session: 2, roll_number: 1, voted_at: new Date("2026-01-06T17:00:00Z"), source_url: houseRollCallUrl(2026, 1) });
    // The 2027 directory's roll 1 says it's the 119th's second session, roll 1.
    const web = new FakeWeb({ [houseRollCallUrl(2027, 1)]: roll(1), [houseRollCallUrl(2027, 2)]: ERROR_PAGE, [houseRollCallUrl(2027, 3)]: ERROR_PAGE, [houseRollCallUrl(2027, 4)]: ERROR_PAGE });
    const ctx = fakeContext(db, web, NOW);
    const stats = await ingestHouseYear(ctx, indexFromFixture(), 2027);
    expect(stats.conflicts).toBe(1);
    expect(db.votes.get("h-119-2-1")!.source_url).toBe(houseRollCallUrl(2026, 1));
    expect(db.written.votes ?? []).toEqual([]);
    expect(ctx.fetchFailures).toEqual([`${houseRollCallUrl(2027, 1)} (roll call ID h-119-2-1 is already stored from another file)`]);
  });
});

describe("source probes (sync check)", () => {
  it("tells files, 'no votes yet' pages and errors apart", () => {
    expect(classifyProbe(200, ROLL_100, "rollcall-vote")).toEqual({ kind: "ok" });
    expect(classifyProbe(200, ERROR_PAGE, "rollcall-vote").kind).toBe("empty");
    expect(classifyProbe(200, fixture("senate/missing.html"), "vote_summary").kind).toBe("empty");
    expect(classifyProbe(404, "", "vote_summary").kind).toBe("empty");
    expect(classifyProbe(500, "", "vote_summary")).toEqual({ kind: "error", detail: "HTTP 500" });
    expect(classifyProbe(403, "<html>", "vote_summary").kind).toBe("error");
    expect(classifyProbe(200, "{}", "vote_summary").kind).toBe("error");
  });
});

describe("maintenance", () => {
  it("rewrites raw_payloads and committee_members, and rebuilds member_votes' two indexes by name, never the whole table (and its TOAST index)", () => {
    expect(MAINTENANCE_STATEMENTS).toEqual([
      "vacuum full raw_payloads",
      "vacuum full committee_members",
      "reindex index concurrently public.member_votes_pkey",
      "reindex index concurrently public.member_votes_member_idx",
    ]);
  });

  it("points at a long-running transaction when a lock wait times out", () => {
    const timeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    expect(describeMaintenanceError("vacuum full raw_payloads", timeout).hint).toMatch(/long-running transaction elsewhere/);
    expect(describeMaintenanceError("x", new Error("disk full")).hint).toBeUndefined();
  });
});

describe("year-boundary edges", () => {
  it("dates a Senate vote on January 1 or 2 in the next year, from the menu's numbering", () => {
    const menu = `<vote_summary><congress>119</congress><session>2</session><congress_year>2026</congress_year><votes>
      <vote><vote_number>00002</vote_number><vote_date>02-Jan</vote_date></vote>
      <vote><vote_number>00001</vote_number><vote_date>30-Dec</vote_date></vote>
      <vote><vote_number>00000</vote_number><vote_date>05-Jan</vote_date></vote>
    </votes></vote_summary>`;
    const parsed = parseSenateVoteMenu(menu)!;
    const byNumber = Object.fromEntries(parsed.votes.map((v) => [v.voteNumber, v.isoDate]));
    expect(byNumber).toEqual({ 0: "2026-01-05", 1: "2026-12-30", 2: "2027-01-02" });
  });

  it("retries a quarantined House vote from the file it was stored from, not one rebuilt from its session", async () => {
    const db = new FakeDb();
    // A 119-2 vote cast on January 2, 2027, filed in the Clerk's 2027 directory.
    const url = houseRollCallUrl(2027, 1);
    db.addVote({ id: "h-119-2-1", chamber: "house", congress: 119, session: 2, roll_number: 1, voted_at: new Date("2027-01-02T17:00:00Z"), source_url: url, status: "quarantined", quarantine_reason: "no member record for 1 voter(s)" });
    db.membersUpdatedAt = db.stamp();
    const web = new FakeWeb({ [url]: ERROR_PAGE });
    await retryQuarantined(fakeContext(db, web, NOW), indexFromFixture(), { limit: 10 });
    expect(web.requested).toEqual([url]);
  });
});

describe("House cross-check", () => {
  it("spends no request on a session with nothing stored", async () => {
    const db = new FakeDb();
    db.answer = ((text: string) => {
      if (/official_totals -> 'congress_gov' as check/.test(text)) return [];
      throw new Error(`unexpected query: ${text}`);
    }) as FakeDb["answer"];
    const ctx = fakeContext(db, new FakeWeb(), NOW);
    let calls = 0;
    ctx.congressGov = { GET: async () => (calls++, { response: new Response(null, { status: 404 }) }) } as unknown as typeof ctx.congressGov;
    expect(await crossCheckHouseSession(ctx, 120, 1)).toMatchObject({ checked: 0, notListed: 0 });
    expect(calls).toBe(0);
  });

  const listing404 = (ctx: ReturnType<typeof fakeContext>) => {
    const asked: string[] = [];
    ctx.congressGov = {
      GET: async (path: string) => (asked.push(path), { response: new Response(null, { status: 404 }), error: {} }),
    } as unknown as typeof ctx.congressGov;
    return asked;
  };

  it("a 404 listing for a session Congress.gov has listed before changes nothing and fails", async () => {
    const db = new FakeDb();
    db.addVote({
      id: "h-119-2-100", chamber: "house", congress: 119, session: 2, roll_number: 100, voted_at: new Date("2026-03-25T19:00:00Z"),
      source_url: houseRollCallUrl(2026, 100), status: "quarantined", quarantine_reason: "Congress.gov disagrees: Democrat yea 210 vs 211",
      check: { status: "mismatch", update_date: "2026-03-26" },
    });
    db.addVote({ id: "h-119-2-101", chamber: "house", congress: 119, session: 2, roll_number: 101, voted_at: new Date("2026-03-25T20:00:00Z"), source_url: houseRollCallUrl(2026, 101), check: { status: "match" } });
    const ctx = fakeContext(db, new FakeWeb(), NOW);
    listing404(ctx);
    await expect(crossCheckHouseSession(ctx, 119, 2)).rejects.toThrow(/HTTP 404, but 2 of this session's stored votes were in its listing before; cross-check of 119-2 skipped, nothing written/);
    expect(db.votes.get("h-119-2-100")).toMatchObject({ status: "quarantined", quarantine_reason: "Congress.gov disagrees: Democrat yea 210 vs 211" });
    expect(db.written.cross_checks ?? []).toEqual([]);
  });

  it("a 404 listing for a session Congress.gov has never listed (a new one) is an empty listing", async () => {
    const db = new FakeDb();
    db.addVote({ id: "h-120-1-1", chamber: "house", congress: 120, session: 1, roll_number: 1, voted_at: new Date("2027-01-03T17:00:00Z"), source_url: houseRollCallUrl(2027, 1) });
    db.addVote({ id: "h-120-1-2", chamber: "house", congress: 120, session: 1, roll_number: 2, voted_at: new Date("2027-01-03T18:00:00Z"), source_url: houseRollCallUrl(2027, 2), check: { status: "not_listed" } });
    const ctx = fakeContext(db, new FakeWeb(), NOW);
    const asked = listing404(ctx);
    expect(await crossCheckHouseSession(ctx, 120, 1)).toMatchObject({ checked: 0, notListed: 2 });
    expect(asked).toEqual(["/house-vote/120/1"]);
    expect(db.votes.get("h-120-1-1")).toMatchObject({ status: "published", check: { status: "not_listed" } });
  });

  it("other listing errors are errors", async () => {
    const ctx = fakeContext(new FakeDb(), new FakeWeb(), NOW);
    ctx.congressGov = { GET: async () => ({ response: new Response(null, { status: 500 }), error: {} }) } as unknown as typeof ctx.congressGov;
    await expect(listHouseVotes(ctx, 120, 1)).rejects.toThrow(/HTTP 500/);
  });
});

describe("House gaps across runs", () => {
  /** Roll 2 of 2027 is the gap: rolls 1 and 3 are stored, cast January 6 and 7. */
  function gapDb(): FakeDb {
    const db = new FakeDb();
    db.addVote({ id: "h-120-1-1", chamber: "house", congress: 120, session: 1, roll_number: 1, voted_at: new Date("2027-01-06T17:00:00Z"), source_url: houseRollCallUrl(2027, 1) });
    db.addVote({ id: "h-120-1-3", chamber: "house", congress: 120, session: 1, roll_number: 3, voted_at: new Date("2027-01-07T17:00:00Z"), source_url: houseRollCallUrl(2027, 3) });
    return db;
  }
  const GAP = houseRollCallUrl(2027, 2);
  const down = { status: 503, body: "busy" };

  it("a fresh gap is asked for every run; a server error on it is listed and makes the run partial", async () => {
    const web = new FakeWeb({ [GAP]: down, [houseRollCallUrl(2027, 3)]: roll(3) }); // roll 3 is re-fetched as recent
    const ctx = fakeContext(gapDb(), web, new Date("2027-01-10T15:00:00Z"));
    await syncRecentVotes(ctx, indexFromFixture(), ctx.now(), 3, GAP_RETRIES_INCREMENTAL);
    expect(web.requested).toContain(GAP);
    expect(ctx.fetchFailures).toEqual([GAP]);
    expect(ctx.summary.skipped_files).toEqual([GAP]);
    expect(ctx.summary.house_gaps_asked).toBe(1);
  });

  it("a week on, the gap is given up: the 30-minute run doesn't ask, and the Sunday nightly asks quietly", async () => {
    const monday = new Date("2027-02-01T15:00:00Z");
    let web = new FakeWeb({ [GAP]: down });
    let ctx = fakeContext(gapDb(), web, monday);
    await syncRecentVotes(ctx, indexFromFixture(), monday, 3, GAP_RETRIES_INCREMENTAL);
    expect(web.requested).not.toContain(GAP);
    expect(nightlyGapRetries(monday).old).toBe(0);

    const sunday = new Date("2027-02-07T08:17:00Z");
    expect(nightlyGapRetries(sunday).old).toBeGreaterThan(0);
    web = new FakeWeb({ [GAP]: down });
    ctx = fakeContext(gapDb(), web, sunday);
    await syncRecentVotes(ctx, indexFromFixture(), sunday, 7, nightlyGapRetries(sunday));
    expect(web.requested).toContain(GAP);
    expect(ctx.fetchFailures).toEqual([]);
    expect(ctx.summary.skipped_files).toBeUndefined();
    expect(ctx.summary.house_old_gaps_asked).toBe(1);

    // If the Clerk has filled it since, it's stored.
    const db = gapDb();
    web = new FakeWeb({ [GAP]: roll(2) });
    ctx = fakeContext(db, web, sunday);
    await syncRecentVotes(ctx, indexFromFixture(), sunday, 7, nightlyGapRetries(sunday));
    expect([...db.votes.values()].some((v) => v.source_url === GAP)).toBe(true);
  });

  it("a file refused for an ID conflict isn't a gap: later runs don't fetch and refuse it again", async () => {
    const db = new FakeDb();
    db.addVote({ id: "h-119-2-1", chamber: "house", congress: 119, session: 2, roll_number: 1, voted_at: new Date("2026-01-06T17:00:00Z"), source_url: houseRollCallUrl(2026, 1) });
    const pages = {
      [houseRollCallUrl(2027, 1)]: roll(1), // claims h-119-2-1, stored from the 2026 file
      [houseRollCallUrl(2027, 2)]: roll(2).replace("25-Mar-2026", "8-Jan-2027"),
    };
    const at = new Date("2027-01-10T15:00:00Z");
    let web = new FakeWeb(pages);
    let ctx = fakeContext(db, web, at);
    await syncRecentVotes(ctx, indexFromFixture(), at, 3, GAP_RETRIES_INCREMENTAL);
    expect(ctx.fetchFailures).toEqual([`${houseRollCallUrl(2027, 1)} (roll call ID h-119-2-1 is already stored from another file)`]);
    expect(ctx.summary.house_conflicts).toEqual([houseRollCallUrl(2027, 1)]);
    db.houseConflicts.push(...(ctx.summary.house_conflicts as string[])); // what sync_runs keeps

    web = new FakeWeb(pages);
    ctx = fakeContext(db, web, new Date("2027-01-10T15:30:00Z"));
    await syncRecentVotes(ctx, indexFromFixture(), ctx.now(), 3, GAP_RETRIES_INCREMENTAL);
    expect(web.requested).not.toContain(houseRollCallUrl(2027, 1));
    expect(ctx.fetchFailures).toEqual([]);
    expect(ctx.summary.house_gaps_asked).toBeUndefined();
  });
});

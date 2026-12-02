/**
 * Rollover rehearsal: the 30-minute sync with the clock set to the first days of January 2027,
 * against saved and synthetic source files. Checks which sessions are read, that the new
 * Congress's missing indexes are "no votes yet" rather than failures, that the outgoing session's
 * last votes are still re-fetched, and that a new member's first vote is published once
 * congress-legislators lists them.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runIncremental } from "../src/jobs/incremental.js";
import { memberIndex, reconcileVotes } from "../src/jobs/votes.js";
import { currentCongress } from "../src/normalize.js";
import { nextSession, planVoteSync, previousSession, sessionLabel } from "../src/sessions.js";
import { houseRollCallUrl } from "../src/sources/house-clerk.js";
import { senateVoteMenuUrl, senateVoteUrl } from "../src/sources/senate.js";
import { CONGRESS_LEGISLATORS_BASE_URL } from "../src/sources/congress-legislators.js";
import { FakeDb, FakeWeb, fakeContext } from "./fake-db.js";

const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8");

/** Eastern wall time in January 2027 (EST, UTC-5). */
const jan2027 = (day: number, hour = 12, minute = 0) => new Date(Date.UTC(2027, 0, day, hour + 5, minute));

const DATES: [string, Date][] = [
  ["Jan 1", jan2027(1, 10)],
  ["Jan 2", jan2027(2, 15)],
  ["Jan 3, 9 a.m.", jan2027(3, 9)],
  ["Jan 3, 3 p.m.", jan2027(3, 15)],
  ["Jan 4", jan2027(4, 10)],
  ["Jan 5", jan2027(5, 10)],
  ["Jan 10", jan2027(10, 10)],
];

describe("session plan", () => {
  it("covers the outgoing session for the week after January 3, and the new year's House directory from January 1", () => {
    const plans = Object.fromEntries(DATES.map(([label, at]) => [label, planVoteSync(at)]));
    const sessions = (label: string) => plans[label]!.sessions.map(sessionLabel);
    expect(sessions("Jan 1")).toEqual(["119-2"]);
    expect(sessions("Jan 2")).toEqual(["119-2"]);
    expect(sessions("Jan 3, 9 a.m.")).toEqual(["120-1", "119-2"]);
    expect(sessions("Jan 3, 3 p.m.")).toEqual(["120-1", "119-2"]);
    expect(sessions("Jan 4")).toEqual(["120-1", "119-2"]);
    expect(sessions("Jan 5")).toEqual(["120-1", "119-2"]);
    expect(sessions("Jan 10")).toEqual(["120-1"]);
    for (const label of ["Jan 1", "Jan 2", "Jan 3, 9 a.m.", "Jan 3, 3 p.m.", "Jan 4", "Jan 5"]) {
      expect(plans[label]!.houseYears).toEqual([2027, 2026]);
    }
    expect(plans["Jan 10"]!.houseYears).toEqual([2027]);
    expect(plans["Jan 3, 9 a.m."]!.sessions[1]).toMatchObject({ outgoing: true, year: 2026 });
    expect(plans["Jan 4"]!.overlap).toBe(true);
    expect(plans["Jan 10"]!.overlap).toBe(false);
  });

  it("ends the overlap seven days after the boundary, at midnight UTC", () => {
    expect(planVoteSync(new Date("2027-01-09T23:59:59Z")).overlap).toBe(true);
    expect(planVoteSync(new Date("2027-01-10T00:00:00Z")).overlap).toBe(false);
  });

  it("covers the second session's start in even years the same way", () => {
    expect(planVoteSync(new Date("2026-01-05T15:00:00Z")).sessions.map(sessionLabel)).toEqual(["119-2", "119-1"]);
    expect(planVoteSync(new Date("2026-01-05T15:00:00Z")).houseYears).toEqual([2026, 2025]);
    expect(planVoteSync(new Date("2026-06-01T15:00:00Z")).sessions.map(sessionLabel)).toEqual(["119-2"]);
    expect(planVoteSync(new Date("2026-12-02T15:00:00Z")).houseYears).toEqual([2026]);
  });

  it("steps between sessions", () => {
    expect(previousSession({ congress: 120, session: 1 })).toEqual({ congress: 119, session: 2 });
    expect(previousSession({ congress: 119, session: 2 })).toEqual({ congress: 119, session: 1 });
    expect(nextSession({ congress: 119, session: 2 })).toEqual({ congress: 120, session: 1 });
    expect(nextSession({ congress: 120, session: 1 })).toEqual({ congress: 120, session: 2 });
  });

  it("makes the 120th the current Congress from January 3", () => {
    expect(currentCongress(jan2027(2, 15)).congress).toBe(119);
    for (const [label, at] of DATES.slice(2)) expect(currentCongress(at).congress, label).toBe(120);
  });
});

// ---------------------------------------------------------------------------------------------
// The incremental job end to end.
// ---------------------------------------------------------------------------------------------

const ERROR_PAGE = fixture("house-clerk/missing.xml"); // the Clerk's 200 "Error sanitizing file" body
const SENATE_HTML = fixture("senate/missing.html"); // senate.gov's HTML page for a missing file

/** The 119th's last stored votes: House roll 100 of 2026 and Senate vote 114 (saved fixtures). */
const HOUSE_LAST = fixture("house-clerk/2026-roll100.xml");
const SENATE_LAST = fixture("senate/vote_119_2_00114.xml");

function senateMenu(congress: number, session: number, year: number, votes: [number, string][]): string {
  const items = votes
    .map(([n, date]) => `<vote><vote_number>${String(n).padStart(5, "0")}</vote_number><vote_date>${date}</vote_date><vote_tally><yeas>1</yeas><nays>0</nays></vote_tally></vote>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><vote_summary><congress>${congress}</congress><session>${session}</session><congress_year>${year}</congress_year><votes>${items}</votes></vote_summary>`;
}

/**
 * The 120th's opening votes: the 119th's quorum call (roll 1) and Speaker election (roll 2),
 * re-dated, with one new member voting in a departed member's place.
 */
const NEW_MEMBER = "N000999";
const opening = (name: string) =>
  fixture(`house-clerk/${name}`)
    .replace("<congress>119</congress>", "<congress>120</congress>")
    .replace("3-Jan-2025", "3-Jan-2027")
    .replace('name-id="A000370"', `name-id="${NEW_MEMBER}"`);
const QUORUM_120 = opening("2025-roll001.xml");
const SPEAKER_120 = opening("2025-roll002.xml");

function seededDb(): FakeDb {
  const db = new FakeDb();
  // Every voter in the 119th's opening votes is a known member (except the new one, below).
  const ids = ["2025-roll001.xml", "2025-roll002.xml"].flatMap((f) => [...fixture(`house-clerk/${f}`).matchAll(/name-id="([A-Z]\d{6})" [^>]*party="([A-Z])"/g)]);
  for (const [, id, party] of ids) {
    if (id === "A000370" || db.members.has(id!)) continue; // A000370 left in this story; a new member votes instead
    db.members.set(id!, { bioguide_id: id!, lis_id: null });
    db.periods.push({ bioguide_id: id!, start_date: "2025-01-03", end_date: "2029-01-03", party: party === "D" ? "Democrat" : "Republican", caucus: null });
  }
  db.membersUpdatedAt = db.stamp();
  db.addVote({
    id: "h-119-2-100", chamber: "house", congress: 119, session: 2, roll_number: 100,
    voted_at: new Date("2026-03-25T19:00:00Z"), source_url: houseRollCallUrl(2026, 100), body: HOUSE_LAST,
  });
  db.addVote({
    id: "s-119-2-110", chamber: "senate", congress: 119, session: 2, roll_number: 110,
    voted_at: new Date("2026-05-01T19:00:00Z"), source_url: senateVoteUrl(119, 2, 110),
  });
  db.addVote({
    id: "s-119-2-114", chamber: "senate", congress: 119, session: 2, roll_number: 114,
    voted_at: new Date("2026-05-11T21:31:00Z"), source_url: senateVoteUrl(119, 2, 114), body: SENATE_LAST,
  });
  return db;
}

/** The sources as they'd answer on the given day: nothing from the 120th until its first vote. */
function web(options: { speakerElection?: boolean; legislatorsListNewMember?: boolean; overrides?: Record<string, { status: number; body: string }> } = {}): FakeWeb {
  const pages: Record<string, { status?: number; body: string } | string> = {
    [houseRollCallUrl(2026, 100)]: HOUSE_LAST,
    [senateVoteUrl(119, 2, 114)]: SENATE_LAST,
    [senateVoteMenuUrl(119, 2)]: senateMenu(119, 2, 2026, [[114, "11-May"], [110, "01-May"]]),
    [senateVoteMenuUrl(120, 1)]: SENATE_HTML,
  };
  for (const roll of [101, 102, 103]) pages[houseRollCallUrl(2026, roll)] = ERROR_PAGE;
  for (const roll of [1, 2, 3, 4, 5]) pages[houseRollCallUrl(2027, roll)] = ERROR_PAGE;
  if (options.speakerElection) {
    pages[houseRollCallUrl(2027, 1)] = QUORUM_120;
    pages[houseRollCallUrl(2027, 2)] = SPEAKER_120;
  }
  const legislator = (id: string, party: string) => ({
    id: { bioguide: id }, name: { first: "New", last: "Member" },
    terms: [{ type: "rep", start: "2027-01-03", end: "2029-01-03", state: "NC", district: 12, party }],
  });
  pages[`${CONGRESS_LEGISLATORS_BASE_URL}/legislators-current.json`] = JSON.stringify(options.legislatorsListNewMember ? [legislator(NEW_MEMBER, "Democrat")] : []);
  return new FakeWeb({ ...pages, ...options.overrides });
}

const only = (requested: string[], fragment: string) => requested.filter((u) => u.includes(fragment));

describe("incremental sync over the rollover", () => {
  it("Jan 1 and 2: reads the 119th's second session, and finds the 2027 House directory empty without failing", async () => {
    for (const at of [jan2027(1, 10), jan2027(2, 15)]) {
      const db = seededDb();
      const w = web();
      const ctx = fakeContext(db, w, at);
      await runIncremental(ctx);
      expect(ctx.fetchFailures).toEqual([]);
      expect(only(w.requested, "vote_menu")).toEqual([senateVoteMenuUrl(119, 2)]);
      expect(only(w.requested, "/evs/2027/")).toEqual([1, 2, 3].map((r) => houseRollCallUrl(2027, r)));
      // Not in the overlap week yet: the 119th's last votes are older than the usual 3-day window.
      expect(w.requested).not.toContain(houseRollCallUrl(2026, 100));
      expect(ctx.summary.vote_sessions).toEqual(["119-2"]);
      expect(ctx.summary.empty_indexes).toEqual(["house 2027"]);
      expect(ctx.summary.quarantine_retry).toBeUndefined(); // only during the overlap week
    }
  });

  it("Jan 3 before noon: reads both sessions; the 120th's missing indexes are 'no votes yet', and the 119th's last votes are re-fetched", async () => {
    const db = seededDb();
    const w = web();
    const ctx = fakeContext(db, w, jan2027(3, 9));
    await runIncremental(ctx);
    expect(ctx.fetchFailures).toEqual([]);
    expect(only(w.requested, "vote_menu")).toEqual([senateVoteMenuUrl(120, 1), senateVoteMenuUrl(119, 2)]);
    expect(ctx.summary.empty_indexes).toEqual(["house 2027", "senate 120-1"]);
    expect(ctx.summary.vote_sessions).toEqual(["120-1", "119-2"]);
    expect(ctx.summary.overlap_week).toBe(true);
    // Corrections to the outgoing session's last votes still land: re-fetched though months old.
    expect(w.requested).toContain(houseRollCallUrl(2026, 100));
    expect(w.requested).toContain(senateVoteUrl(119, 2, 114));
    expect(w.requested).not.toContain(senateVoteUrl(119, 2, 110)); // 10 days before the last vote
    // And the 2026 directory is still walked for any later roll. (Only roll 100 of 2026 is stored
    // here, so 1-99 look like gaps, but the vote above them is months old: they're given up, and
    // the 30-minute run doesn't ask for them.)
    expect(only(w.requested, "/evs/2026/")).toEqual([100, 101, 102, 103].map((r) => houseRollCallUrl(2026, r)));
    expect(ctx.summary.house_gaps_asked).toBeUndefined();
    expect(ctx.summary.skipped_files).toBeUndefined();
    expect(db.written.votes ?? []).toEqual([]); // unchanged files aren't rewritten
  });

  it("Jan 3 after noon: the Speaker election is stored as an election, quarantined until the new member is listed, then published", async () => {
    const db = seededDb();
    const run = async (at: Date, w: FakeWeb) => {
      const ctx = fakeContext(db, w, at);
      await runIncremental(ctx);
      if (ctx.summary.members_refreshed !== undefined) db.incrementalMemberRefreshes.push(at);
      return ctx;
    };

    // 3 p.m.: congress-legislators hasn't added the new member yet. Members are refreshed once anyway.
    let ctx = await run(jan2027(3, 15), web({ speakerElection: true }));
    expect(ctx.fetchFailures).toEqual([]);
    const first = db.votes.get("h-120-1-2")!;
    expect(first).toMatchObject({ kind: "election", status: "quarantined" });
    expect(first.quarantine_reason).toMatch(/no member record for 1 voter/);
    expect(first.source_url).toBe(houseRollCallUrl(2027, 2));
    expect(db.votes.get("h-120-1-1")).toMatchObject({ kind: "roll_call", status: "quarantined" }); // the quorum call
    expect(ctx.summary.members_refreshed).toBe(0);
    expect(ctx.summary.empty_indexes).toEqual(["senate 120-1"]);

    // 3:37 p.m.: the file now lists them, but members were refreshed under 3 hours ago: no new fetch.
    let w = web({ speakerElection: true, legislatorsListNewMember: true });
    ctx = await run(jan2027(3, 15, 37), w);
    expect(ctx.summary.members_refreshed).toBeUndefined();
    expect(only(w.requested, "legislators")).toEqual([]);
    expect(db.votes.get("h-120-1-2")!.status).toBe("quarantined");
    expect(ctx.summary.quarantine_retry).toMatchObject({ considered: 0 });

    // 6:10 p.m.: over 3 hours on, members are refreshed again; the vote is retried and published.
    w = web({ speakerElection: true, legislatorsListNewMember: true });
    ctx = await run(jan2027(3, 18, 10), w);
    expect(ctx.summary.members_refreshed).toBe(1);
    expect(db.votes.get("h-120-1-2")).toMatchObject({ kind: "election", status: "published", quarantine_reason: null });
    expect(db.votes.get("h-120-1-1")).toMatchObject({ kind: "roll_call", status: "published" });
    expect(ctx.summary.quarantine_retry).toMatchObject({ considered: 2, published: 2, quarantined: 0, gaveUp: [] });
    const choices = (db.written.election_votes ?? []) as { bioguide_id: string; candidate: string }[];
    expect(choices.find((c) => c.bioguide_id === NEW_MEMBER)?.candidate).toBe("Jeffries");
    // The election's choices never go to member_votes, so never into party stats; the quorum call's do.
    const positions = (db.written.member_votes ?? []) as { vote_id: string }[];
    expect(positions.some((r) => r.vote_id === "h-120-1-2")).toBe(false);
    expect(positions.some((r) => r.vote_id === "h-120-1-1")).toBe(true);
    expect(ctx.changedTags.has("vote:h-120-1-2")).toBe(true);
    // The overlap week's retries follow member refreshes, so they don't use up the nightly retry cap.
    expect(db.votes.get("h-120-1-2")!.retries).toBe(0);
  });

  it("a new member the bill sync stored as a stub stays unknown to the votes until the member refresh fills the real row", async () => {
    const db = seededDb();
    // A bill they cosponsored was read first: members has a stub row for them (no party periods).
    db.members.set(NEW_MEMBER, { bioguide_id: NEW_MEMBER, lis_id: null, is_stub: true });
    const run = async (at: Date, w: FakeWeb) => {
      const ctx = fakeContext(db, w, at);
      await runIncremental(ctx);
      if (ctx.summary.members_refreshed !== undefined) db.incrementalMemberRefreshes.push(at);
      return ctx;
    };

    let ctx = await run(jan2027(3, 15), web({ speakerElection: true }));
    expect(db.votes.get("h-120-1-2")).toMatchObject({ status: "quarantined" });
    expect(db.votes.get("h-120-1-2")!.quarantine_reason).toMatch(/no member record for 1 voter/);
    expect(db.votes.get("h-120-1-1")).toMatchObject({ status: "quarantined" });

    ctx = await run(jan2027(3, 18, 10), web({ speakerElection: true, legislatorsListNewMember: true }));
    expect(ctx.summary.members_refreshed).toBe(1);
    expect(db.members.get(NEW_MEMBER)!.is_stub).toBe(false);
    expect(db.votes.get("h-120-1-2")).toMatchObject({ status: "published", quarantine_reason: null });
    expect(db.votes.get("h-120-1-1")).toMatchObject({ status: "published" });
  });

  it("recovers a House roll that failed while a later one loaded: listed as skipped, then asked for again", async () => {
    const db = seededDb();
    const down = { status: 503, body: "busy" };
    let w = web({ speakerElection: true, overrides: { [houseRollCallUrl(2027, 1)]: down } });
    let ctx = fakeContext(db, w, jan2027(3, 15));
    await runIncremental(ctx); // a partial run: fetchFailures is what makes it partial
    expect(ctx.fetchFailures).toEqual([houseRollCallUrl(2027, 1)]);
    expect(ctx.summary.skipped_files).toContain(houseRollCallUrl(2027, 1));
    expect(db.votes.has("h-120-1-2")).toBe(true);
    expect(db.votes.has("h-120-1-1")).toBe(false);

    // Next run: roll 2 is the highest stored, so the walk starts at 3, and roll 1 is asked for again.
    w = web({ speakerElection: true });
    ctx = fakeContext(db, w, jan2027(3, 15, 37));
    await runIncremental(ctx);
    expect(ctx.fetchFailures).toEqual([]);
    expect(w.requested).toContain(houseRollCallUrl(2027, 1));
    expect(db.votes.get("h-120-1-1")).toMatchObject({ kind: "roll_call", source_url: houseRollCallUrl(2027, 1) });
    expect(ctx.summary.skipped_files ?? []).not.toContain(houseRollCallUrl(2027, 1));
  });

  it("Jan 4 and 5: still both sessions; Jan 10: the 120th only", async () => {
    for (const at of [jan2027(4, 10), jan2027(5, 10)]) {
      const w = web();
      const ctx = fakeContext(seededDb(), w, at);
      await runIncremental(ctx);
      expect(ctx.fetchFailures).toEqual([]);
      expect(only(w.requested, "vote_menu")).toEqual([senateVoteMenuUrl(120, 1), senateVoteMenuUrl(119, 2)]);
    }
    const w = web();
    const ctx = fakeContext(seededDb(), w, jan2027(10, 10));
    await runIncremental(ctx);
    expect(ctx.fetchFailures).toEqual([]);
    expect(only(w.requested, "vote_menu")).toEqual([senateVoteMenuUrl(120, 1)]);
    expect(only(w.requested, "/evs/2026/")).toEqual([]);
    expect(ctx.summary.vote_sessions).toEqual(["120-1"]);
  });

  it("still reports a real outage: a 5xx on the new menu fails the run, after the other sources and the retries", async () => {
    const w = web({ overrides: { [senateVoteMenuUrl(120, 1)]: { status: 503, body: "down" } } });
    const ctx = fakeContext(seededDb(), w, jan2027(3, 15));
    await expect(runIncremental(ctx)).rejects.toThrow(/HTTP 503/);
    expect(w.requested).toContain(senateVoteMenuUrl(119, 2));
    expect(ctx.summary.quarantine_retry).toBeDefined(); // new members' votes were still retried
  });

  it("a Senate menu that's missing or HTML for a session with stored votes fails the run; it isn't 'no votes yet'", async () => {
    const db = seededDb();
    db.addVote({ id: "s-120-1-1", chamber: "senate", congress: 120, session: 1, roll_number: 1, voted_at: new Date("2027-01-06T18:00:00Z"), source_url: senateVoteUrl(120, 1, 1) });
    const w = web(); // the 120-1 menu answers with senate.gov's HTML page
    const ctx = fakeContext(db, w, jan2027(8, 10));
    await expect(runIncremental(ctx)).rejects.toThrow(/vote menu for 120-1 is missing, unreadable or empty, but votes of this session are already stored/);
    expect(ctx.summary.empty_indexes ?? []).not.toContain("senate 120-1");
    expect(w.requested).toContain(senateVoteMenuUrl(119, 2)); // the other session was still read
    expect(only(w.requested, "/evs/2027/").length).toBeGreaterThan(0);
  });

  it("a senate.gov block (403 after the backoff) ends the Senate part of the run, not the next menu after another backoff", async () => {
    const w = web({ overrides: { [senateVoteMenuUrl(120, 1)]: { status: 403, body: "Forbidden" } } });
    const ctx = fakeContext(seededDb(), w, jan2027(3, 15));
    await expect(runIncremental(ctx)).rejects.toThrow(/HTTP 403/);
    expect(only(w.requested, "vote_menu").every((u) => u === senateVoteMenuUrl(120, 1))).toBe(true);
    expect(w.requested).not.toContain(senateVoteMenuUrl(119, 2));
    expect(ctx.summary.senate_blocked).toBe(true);
  });

  it("still reports a real outage: the Clerk answering 5xx for a new year's first rolls leaves failures (a partial run)", async () => {
    const down = { status: 500, body: "error" };
    const w = web({ overrides: Object.fromEntries([1, 2, 3].map((r) => [houseRollCallUrl(2027, r), down])) });
    const ctx = fakeContext(seededDb(), w, jan2027(4, 10));
    await runIncremental(ctx);
    expect(ctx.fetchFailures).toEqual([1, 2, 3].map((r) => houseRollCallUrl(2027, r)));
    expect(ctx.summary.empty_indexes ?? []).not.toContain("house 2027");
  });

  it("nightly on Jan 5: a Congress.gov 404 for the 119th's listing changes no stored check and fails the run; the empty 120th costs no request", async () => {
    const db = seededDb();
    Object.assign(db.votes.get("h-119-2-100")!, {
      status: "quarantined",
      quarantine_reason: "Congress.gov disagrees: Democrat yea 210 vs 211",
      check: { status: "mismatch", update_date: "2026-03-26" },
    });
    const ctx = fakeContext(db, web(), jan2027(5, 3, 17));
    const asked: string[] = [];
    ctx.congressGov = {
      GET: async (path: string) => (asked.push(path), { response: new Response(null, { status: 404 }), error: {} }),
    } as unknown as typeof ctx.congressGov;
    await expect(reconcileVotes(ctx, await memberIndex(ctx))).rejects.toThrow(/cross-check of 119-2 skipped, nothing written/);
    expect(db.votes.get("h-119-2-100")).toMatchObject({ status: "quarantined", quarantine_reason: "Congress.gov disagrees: Democrat yea 210 vs 211" });
    expect(db.written.cross_checks ?? []).toEqual([]);
    expect(asked).toEqual(["/house-vote/119/2"]);
  });
});

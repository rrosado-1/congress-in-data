/**
 * The bill parsers, on real Congress.gov responses (fixtures/congress-gov/bills/real/, saved
 * Dec 2, 2026) and, for what those don't cover, the synthetic ones (see that folder's README).
 */
import { describe, expect, it } from "vitest";
import {
  BillParseError,
  committeeActivity,
  dayOf,
  dedupeCosponsors,
  hasTime,
  instantOf,
  orderActions,
  parseActionsPage,
  parseBillItem,
  parseBillList,
  parseCommitteesPage,
  parseCosponsorsPage,
  sourceSystemCode,
  statusActionsFromRows,
  type ParsedAction,
} from "../src/bills/parse.js";
import { needsFetch } from "../src/bills/ingest.js";
import { actionsFromRows } from "../src/bills/derive.js";
import { actionsFromCongressGov, type CongressGovAction } from "../src/bills/status.js";
import { pgTextArray } from "../src/bills/store.js";
import { REAL_BILLS, billFixture, fromPgTextArray } from "./fake-bills.js";

const real = (name: string) => billFixture(`real/${name}`);
const synthetic = (name: string) => billFixture(`synthetic/${name}`);
const actionsOf = (json: unknown) => parseActionsPage(json).actions;
const rowsOf = (json: unknown) => orderActions(actionsOf(json)).rows;

describe("listings (real)", () => {
  it("reads a backfill page: both update dates are bare dates", () => {
    const page = parseBillList(real("bill-119-hr"));
    expect(page.count).toBe(11170);
    expect(page.skipped).toBe(0);
    expect(page.bills.map((b) => b.id)).toEqual(["119-hr-134", "119-hr-173", "119-hr-209", "119-hr-68", "119-hr-144"]);
    expect(page.bills[0]).toEqual({ id: "119-hr-134", congress: 119, billType: "hr", number: 134, updateDate: "2026-09-19", updateDateIncludingText: "2026-09-19" });
    for (const b of page.bills) expect([hasTime(b.updateDate), hasTime(b.updateDateIncludingText!)]).toEqual([false, false]);
  });

  it("reads the other types' listings", () => {
    expect(parseBillList(real("bill-119-s"))).toMatchObject({ count: 5814, bills: [{ id: "119-s-5", updateDate: "2026-10-22" }] });
    expect(parseBillList(real("bill-119-hjres"))).toMatchObject({ count: 222, bills: [{ id: "119-hjres-1" }] });
    expect(parseBillList(real("bill-119-hres"))).toMatchObject({ count: 1677, bills: [{ id: "119-hres-9" }] });
  });

  it("keeps every Congress in the updated-bills listing (the 30-minute sync filters)", () => {
    const page = parseBillList(real("bill-updated"));
    expect(page.count).toBe(256);
    expect(page.bills.map((b) => b.id)).toEqual(["117-hr-3246", "117-s-2390", "117-hr-4576", "117-s-2498", "117-hr-2834"]);
  });

  it("reads the law listing the same way", () => {
    const page = parseBillList(real("law-119"));
    expect(page.count).toBe(151);
    expect(page.bills.map((b) => b.id)).toEqual(["119-hr-8552", "119-hr-4930", "119-hr-1550", "119-hr-10159", "119-hr-8352"]);
  });

  it("skips an unknown type, counting it, and refuses a page without bills or a bill without its updateDate", () => {
    expect(parseBillList({ bills: [{ congress: 119, type: "TREATY", number: "1", updateDate: "2025-01-01" }], pagination: { count: 1 } })).toMatchObject({ bills: [], skipped: 1 });
    expect(() => parseBillList({ results: [] })).toThrow(BillParseError);
    expect(() => parseBillList({ bills: [{ congress: 119, type: "HR", number: "1" }] })).toThrow(/updateDate/);
  });
});

describe("items (real)", () => {
  it("reads a bill that became law", () => {
    expect(parseBillItem(real("bill-119-hr-8552"))).toEqual({
      id: "119-hr-8552",
      congress: 119,
      billType: "hr",
      number: 8552,
      title: "Veterans’ Compensation Cost-of-Living Adjustment Act of 2026",
      introducedDate: "2026-04-28",
      originChamber: "house",
      policyArea: "Armed Forces and National Security",
      sponsor: { bioguideId: "L000603", firstName: "Morgan", lastName: "Luttrell", fullName: "Morgan Luttrell" },
      latestActionDate: "2026-11-23",
      latestActionText: "Became Public Law No: 119-149.",
      laws: ["Public Law 119-149"],
      apiUpdateDate: "2026-11-25T14:39:26.000Z",
      counts: { actions: 23, cosponsors: 5, cosponsorsIncludingWithdrawn: 5, committees: 1 },
    });
  });

  it("reads the item's updateDate as a timestamp, and a missing list container as empty", () => {
    expect(parseBillItem(real("bill-119-s-5"))).toMatchObject({
      id: "119-s-5",
      originChamber: "senate",
      laws: ["Public Law 119-1"],
      apiUpdateDate: "2026-10-22T21:23:22.000Z",
      counts: { actions: 39, cosponsors: 53, cosponsorsIncludingWithdrawn: 53, committees: 0 },
    });
    expect(parseBillItem(real("bill-119-hjres-1"))).toMatchObject({ laws: [], latestActionDate: "2026-09-02", counts: { actions: 15, cosponsors: 2, committees: 1 } });
    expect(parseBillItem(real("bill-119-hres-9")).counts).toEqual({ actions: 3, cosponsors: 0, cosponsorsIncludingWithdrawn: 0, committees: 1 });
  });

  it("refuses an unknown type or a missing updateDate", () => {
    const item = real("bill-119-hres-9") as { bill: Record<string, unknown> };
    expect(() => parseBillItem({ bill: { ...item.bill, type: "TREATY" } })).toThrow(/unknown bill type/);
    expect(() => parseBillItem({ bill: { ...item.bill, updateDate: undefined } })).toThrow(/updateDate/);
    expect(() => parseBillItem({})).toThrow(BillParseError);
  });
});

describe("actions (real)", () => {
  it("reads Senate actions, which have no source code, as source system 0", () => {
    const senate = actionsOf(real("bill-119-hr-8552-actions")).filter((a) => a.text.startsWith("Received in the Senate") || a.text.startsWith("Message on Senate"));
    expect(senate).toHaveLength(2);
    for (const a of senate) expect(a).toMatchObject({ sourceSystem: 0, code: null, time: null });
    expect(sourceSystemCode("Senate")).toBe(0);
    expect(sourceSystemCode("House floor actions")).toBe(2);
    expect(sourceSystemCode("Something new")).toBeNull();
  });

  it("reads recorded votes as vote IDs, and House times", () => {
    const list = actionsOf(real("bill-119-s-5-actions"));
    expect(list).toHaveLength(39);
    const passage = list.find((a) => a.code === "H37100")!;
    expect(passage).toMatchObject({ date: "2025-01-22", time: "17:04:55", sourceSystem: 2, type: "Floor" });
    expect(passage.recordedVotes).toEqual([{ chamber: "House", congress: 119, session: 1, rollNumber: 23, voteId: "h-119-1-23" }]);
    expect(actionsOf(real("bill-119-hjres-1-actions"))[0]!.recordedVotes.map((v) => v.voteId)).toEqual(["h-119-2-293"]);
  });

  it("stores them oldest first, both source systems' records of a vote kept", () => {
    const rows = rowsOf(real("bill-119-s-5-actions"));
    expect(rows).toHaveLength(39);
    expect(rows[0]).toMatchObject({ seq: 0, action_date: "2025-01-06", action_code: "10000", text: "Introduced in Senate" });
    expect(rows.at(-1)).toMatchObject({ seq: 38, action_date: "2025-01-29", action_code: "E40000" });
    expect(rows.filter((r) => r.vote_ids).map((r) => r.vote_ids)).toEqual([
      ["s-119-1-1"],
      ["s-119-1-2"],
      ["s-119-1-5"],
      ["s-119-1-7"],
      ["s-119-1-7"],
      ["h-119-1-23"],
      ["h-119-1-23"],
    ]);
  });

  it("keeps the order within a day: the House's times, and Congress.gov's order where there are none", () => {
    const rows = rowsOf(real("bill-119-hr-8552-actions"));
    const day = (date: string) => rows.filter((r) => r.action_date === date).map((r) => r.action_code);
    expect(day("2026-11-09")).toEqual(["H30300", "H30000", "H8D000", "8000", "H37300", "H38310"]);
    expect(day("2026-11-23")).toEqual(["36000", "E30000", "36000", "E40000"]);
    expect(rows.filter((r) => r.action_date === "2026-11-23").map((r) => r.text)).toEqual([
      "Signed by President.",
      "Signed by President.",
      "Became Public Law No: 119-149.",
      "Became Public Law No: 119-149.",
    ]);
    expect(day("2026-04-28")).toEqual(["1000", "Intro-H", "H11100"]);
  });

  it("stores an action listed twice word for word once", () => {
    const { rows, duplicates } = orderActions(actionsOf(real("bill-119-hres-9-actions")));
    expect(duplicates).toBe(1);
    expect(rows.map((r) => [r.action_code, r.text])).toEqual([
      ["1025", "Submitted in House"],
      ["H11100", "Referred to the House Committee on Foreign Affairs."],
    ]);
  });

  it("finds no word-for-word repeats in the other real bills", () => {
    for (const [type, number] of REAL_BILLS.filter(([t]) => t !== "hres")) {
      expect(orderActions(actionsOf(real(`bill-119-${type}-${number}-actions`))).duplicates, `${type} ${number}`).toBe(0);
    }
  });

  it("keeps a list that's already oldest first", () => {
    const newestFirst = actionsOf(real("bill-119-hjres-1-actions"));
    expect(orderActions([...newestFirst].reverse()).rows).toEqual(orderActions(newestFirst).rows);
  });

  it("merges the roll calls of a repeated action, and keeps different source systems apart", () => {
    const base: ParsedAction = { date: "2025-03-01", time: null, text: "Passed.", type: "Floor", code: "X", sourceSystem: 0, recordedVotes: [], committees: [] };
    const vote = (roll: number) => ({ chamber: "Senate" as const, congress: 119, session: 1, rollNumber: roll, voteId: `s-119-1-${roll}` });
    const { rows, duplicates } = orderActions([{ ...base, recordedVotes: [vote(2)] }, { ...base, recordedVotes: [vote(1), vote(2)] }]);
    expect(duplicates).toBe(1);
    expect(rows[0]!.vote_ids?.sort()).toEqual(["s-119-1-1", "s-119-1-2"]);
    expect(orderActions([base, { ...base, sourceSystem: 9 }]).rows).toHaveLength(2);
  });

  it("keeps the same words from two committees on one day apart, and stores each action's committees", () => {
    const markup = (code: string) => ({
      actionDate: "2026-06-03", text: "Committee Consideration and Mark-up Session Held", type: "Committee", actionCode: "H15001",
      sourceSystem: { code: 1, name: "House committee actions" }, committees: [{ systemCode: code, name: code }],
    });
    const { rows, duplicates } = orderActions(parseActionsPage({ actions: [markup("hsju00"), markup("HSBU00"), markup("hsju00")] }).actions);
    expect(duplicates).toBe(1);
    expect(rows.map((r) => r.committee_codes)).toEqual([["hsju00"], ["hsbu00"]]);
    // Real: the subcommittee's referral names it; an action naming none has null.
    const real8552 = rowsOf(real("bill-119-hr-8552-actions"));
    expect(real8552.find((r) => r.text.startsWith("Referred to the Subcommittee"))!.committee_codes).toEqual(["hsvr09"]);
    expect(real8552[0]!.committee_codes).toBeNull();
  });

  it("refuses an action without a date, a page with no action text, and an incomplete recorded vote", () => {
    expect(() => parseActionsPage({ actions: [{ text: "x" }] })).toThrow(/actionDate/);
    expect(() => parseActionsPage({ actions: [{ actionDate: "2025-01-01" }] })).toThrow(/text/);
    expect(() => parseActionsPage({ actions: [{ actionDate: "2025-01-01", text: "  " }, { actionDate: "2025-01-02" }] })).toThrow(/no action on the page has text/);
    expect(() => parseActionsPage({ actions: [{ actionDate: "2025-01-01", text: "x", recordedVotes: [{ chamber: "House", congress: 119 }] }] })).toThrow(/recordedVote/);
    expect(() => parseActionsPage({})).toThrow(BillParseError);
  });

  it("leaves out an action without text when others on the page have it, and counts it", () => {
    const page = parseActionsPage({
      actions: [
        { actionDate: "2025-12-04", text: "" },
        { actionDate: "2025-12-04", text: "Read twice and referred to the Committee on Finance." },
        { actionDate: "2025-12-04", text: "Introduced in Senate" },
      ],
      pagination: { count: 3 },
    });
    expect(page.actions.map((a) => a.text)).toEqual(["Read twice and referred to the Committee on Finance.", "Introduced in Senate"]);
    expect(page.withoutText).toBe(1);
    expect(page.count).toBe(3);
    expect(parseActionsPage({ actions: [] })).toEqual({ actions: [], count: 0, withoutText: 0 });
  });

  it("reads the synthetic vetoed bill", () => {
    const rows = rowsOf(synthetic("bill-119-s-202-actions"));
    expect(rows.map((r) => r.action_code)).toContain("31000");
    expect(rows.filter((r) => r.source_system === 0)).toHaveLength(4);
  });
});

describe("rebuilding PR 6's input from stored rows", () => {
  it("matches actionsFromCongressGov on every real bill, with the Senate's code and the committees filled in and a repeat once", () => {
    for (const [type, number] of REAL_BILLS) {
      const raw = (real(`bill-119-${type}-${number}-actions`) as { actions: CongressGovAction[] }).actions;
      const rows = rowsOf({ actions: raw });
      const expected = actionsFromCongressGov(raw)
        .filter((a, i, all) => i === 0 || JSON.stringify(a) !== JSON.stringify(all[i - 1]));
      // Read back in any order: seq decides.
      expect(actionsFromRows([...rows].reverse()), `${type} ${number}`).toEqual(expected);
    }
  });

  it("reads a stored date that comes back as a Date", () => {
    const [row] = statusActionsFromRows([{ seq: 0, action_date: new Date("2025-01-15T00:00:00Z") as unknown as string, text: "x", action_code: null, source_system: 7, vote_ids: null }]);
    expect(row).toEqual({ date: "2025-01-15", text: "x", code: null, sourceSystem: { code: 7 }, recordedVotes: [] });
  });
});

describe("cosponsors", () => {
  it("reads real ones, with the original flag as a boolean", () => {
    const { cosponsors, count } = parseCosponsorsPage(real("bill-119-hr-8552-cosponsors"));
    expect(count).toBe(5);
    expect(cosponsors).toHaveLength(5);
    expect(cosponsors[0]).toEqual({ member: { bioguideId: "M001220", firstName: "Morgan", lastName: "McGarvey", fullName: "Morgan McGarvey" }, sponsorshipDate: "2026-04-28", isOriginal: true, withdrawnDate: null });
    expect(cosponsors[2]!.member.fullName).toBe("Eugene Simon Vindman");
    const s5 = parseCosponsorsPage(real("bill-119-s-5-cosponsors"));
    expect(s5.count).toBe(53);
    expect(dedupeCosponsors(s5.cosponsors)).toHaveLength(53);
  });

  it("keeps one row per member: the standing entry over a withdrawn one (synthetic)", () => {
    const { cosponsors, count } = parseCosponsorsPage(synthetic("bill-119-hr-101-cosponsors"));
    // Paged by countIncludingWithdrawnCosponsors (4), not count (3): withdrawn entries are on the pages too.
    expect(count).toBe(4);
    expect(cosponsors[3]).toMatchObject({ withdrawnDate: "2025-01-12", isOriginal: false });
    const rows = dedupeCosponsors(cosponsors);
    expect(rows.map((r) => r.member.bioguideId)).toEqual(["Q900002", "Q900003", "Q900099"]);
    expect(rows[1]).toMatchObject({ isOriginal: true, withdrawnDate: null });
  });

  it("keeps the later of two withdrawn entries", () => {
    const m = { bioguideId: "Q1", firstName: "A", lastName: "B", fullName: "A B" };
    const rows = dedupeCosponsors([
      { member: m, sponsorshipDate: "2025-01-01", isOriginal: true, withdrawnDate: "2025-01-05" },
      { member: m, sponsorshipDate: "2025-02-01", isOriginal: false, withdrawnDate: "2025-03-01" },
    ]);
    expect(rows).toEqual([{ member: m, sponsorshipDate: "2025-02-01", isOriginal: false, withdrawnDate: "2025-03-01" }]);
  });

  it("refuses a cosponsor without a bioguideId", () => {
    expect(() => parseCosponsorsPage({ cosponsors: [{ firstName: "x" }] })).toThrow(/bioguideId/);
  });
});

describe("committees (real)", () => {
  it("flattens committee and subcommittee activities, dated in Washington, names in one case", () => {
    const { committees, count } = parseCommitteesPage(real("bill-119-hr-8552-committees"));
    expect(count).toBe(1);
    expect(committees).toEqual([
      { committee_code: "hsvr00", activity: "Referred to", activity_date: "2026-04-28" },
      { committee_code: "hsvr09", activity: "Reported by", activity_date: "2026-06-30" },
      { committee_code: "hsvr09", activity: "Markup by", activity_date: "2026-06-30" },
      // 03:23 UTC: the evening before in Washington, the day the actions give.
      { committee_code: "hsvr09", activity: "Hearings by (subcommittee)", activity_date: "2026-06-25" },
      { committee_code: "hsvr09", activity: "Referred to", activity_date: "2026-06-22" },
    ]);
    const actionDays = new Set(rowsOf(real("bill-119-hr-8552-actions")).map((r) => r.action_date));
    for (const c of committees) expect(actionDays.has(c.activity_date), c.activity).toBe(true);
  });

  it("reads an empty list and another bill's", () => {
    expect(parseCommitteesPage(real("bill-119-s-5-committees"))).toEqual({ committees: [], count: 0, withoutDate: 0 });
    expect(parseCommitteesPage(real("bill-119-hjres-1-committees")).committees.map((c) => [c.activity, c.activity_date])).toEqual([
      ["Reported by", "2026-07-06"],
      ["Markup by", "2026-06-03"],
      ["Referred to", "2025-01-03"],
    ]);
  });

  it("treats one activity written in two cases as one", () => {
    expect(committeeActivity("Referred To")).toBe("Referred to");
    expect(committeeActivity("  Hearings  By (subcommittee) ")).toBe("Hearings by (subcommittee)");
    const unit = { systemCode: "hsju00", activities: [{ name: "Referred To", date: "2025-01-03T15:00:00Z" }, { name: "Referred to", date: "2025-01-03T16:00:00Z" }] };
    expect(parseCommitteesPage({ committees: [unit] }).committees).toEqual([{ committee_code: "hsju00", activity: "Referred to", activity_date: "2025-01-03" }]);
  });

  it("drops an activity listed twice, and refuses a committee without a code or a page with no dated activity", () => {
    const unit = { systemCode: "SSSY00", activities: [{ name: "Referred to", date: "2025-03-03T20:11:00Z" }, { name: "Referred to", date: "2025-03-03T21:00:00Z" }] };
    expect(parseCommitteesPage({ committees: [unit] }).committees).toEqual([{ committee_code: "sssy00", activity: "Referred to", activity_date: "2025-03-03" }]);
    expect(() => parseCommitteesPage({ committees: [{ activities: [] }] })).toThrow(/systemCode/);
    expect(() => parseCommitteesPage({ committees: [{ systemCode: "x", activities: [{ name: "Referred to" }] }] })).toThrow(/date/);
  });

  it("leaves out an activity without a date when others on the page have one, and counts it", () => {
    const page = parseCommitteesPage({
      committees: [
        { systemCode: "HSGO00", activities: [{ name: "Referred to", date: "2026-05-01T14:00:00Z" }, { name: "Markup by" }] },
        { systemCode: "HSJU00", activities: [{ name: "Referred to", date: "2026-05-01T14:00:00Z" }] },
      ],
    });
    expect(page.committees).toEqual([
      { committee_code: "hsgo00", activity: "Referred to", activity_date: "2026-05-01" },
      { committee_code: "hsju00", activity: "Referred to", activity_date: "2026-05-01" },
    ]);
    expect(page.withoutDate).toBe(1);
  });
});

describe("dates", () => {
  it("reads days and instants", () => {
    expect(dayOf("2025-01-03")).toBe("2025-01-03");
    expect(dayOf("2025-01-04T03:00:00Z")).toBe("2025-01-03");
    expect(dayOf("nonsense")).toBeNull();
    expect(instantOf("2025-01-03")?.toISOString()).toBe("2025-01-03T00:00:00.000Z");
    expect(instantOf("2025-01-03T08:06:04Z")?.toISOString()).toBe("2025-01-03T08:06:04.000Z");
  });
});

describe("pgTextArray", () => {
  it("quotes every element, and round-trips", () => {
    for (const values of [[], ["Public Law 119-21"], ['a "quoted" \\ value', "b,c", "{}"]]) {
      expect(fromPgTextArray(pgTextArray(values))).toEqual(values);
    }
    expect(pgTextArray(["Public Law 119-21", "Private Law 119-1"])).toBe('{"Public Law 119-21","Private Law 119-1"}');
  });
});

describe("needsFetch", () => {
  const at = (iso: string) => new Date(iso);
  const listed = (updateDate: string, withText: string | null = updateDate) => ({ updateDate, updateDateIncludingText: withText });

  it("reads a bill never read", () => {
    expect(needsFetch(listed("2025-06-01"), undefined, null)).toBe(true);
    expect(needsFetch(listed("2025-06-01"), { apiUpdateDate: null, fetchedAt: null }, null)).toBe(true);
  });

  it("skips a bill read since the pass started, whatever the listing says", () => {
    const stored = { apiUpdateDate: at("2025-06-01T00:00:00Z"), fetchedAt: at("2025-11-01T10:00:00Z") };
    expect(needsFetch(listed("2025-11-01"), stored, at("2025-11-01T09:00:00Z"))).toBe(false);
  });

  it("with bare dates (real listings), reads again unless the copy was read after that day was over", () => {
    const readDuring = { apiUpdateDate: at("2025-07-01T10:00:00Z"), fetchedAt: at("2025-07-01T18:00:00Z") };
    const readAfter = { apiUpdateDate: at("2025-07-01T10:00:00Z"), fetchedAt: at("2025-07-02T07:00:00Z") };
    expect(needsFetch(listed("2025-07-01"), readDuring, null)).toBe(true);
    expect(needsFetch(listed("2025-07-01"), readAfter, null)).toBe(false);
  });

  it("compares a timestamped updateDateIncludingText with when it was read, with a clock margin (if listings ever give one)", () => {
    const stored = { apiUpdateDate: at("2025-06-01T00:00:00Z"), fetchedAt: at("2025-07-01T12:00:00Z") };
    expect(needsFetch(listed("2025-07-01", "2025-07-01T13:00:00Z"), stored, null)).toBe(true);
    expect(needsFetch(listed("2025-07-01", "2025-07-01T11:58:00Z"), stored, null)).toBe(true);
    expect(needsFetch(listed("2025-07-01", "2025-07-01T11:50:00Z"), stored, null)).toBe(false);
  });

  it("compares a timestamped updateDate with the stored one", () => {
    const stored = { apiUpdateDate: at("2025-07-01T12:00:00Z"), fetchedAt: at("2025-07-01T12:01:00Z") };
    expect(needsFetch(listed("2025-07-01T12:00:00Z", null), stored, null)).toBe(false);
    expect(needsFetch(listed("2025-07-02T08:00:00Z", null), stored, null)).toBe(true);
  });
});

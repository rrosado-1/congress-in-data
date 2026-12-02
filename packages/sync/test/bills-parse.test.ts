/**
 * The bill parsers, against the synthetic fixtures (see fixtures/congress-gov/bills/README.md).
 */
import { describe, expect, it } from "vitest";
import {
  BillParseError,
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
  statusActionsFromRows,
  type ParsedAction,
} from "../src/bills/parse.js";
import { needsFetch } from "../src/bills/ingest.js";
import { pgTextArray } from "../src/bills/store.js";
import { billFixture, fromPgTextArray } from "./fake-bills.js";

describe("parseBillList", () => {
  it("reads a backfill page", () => {
    const page = parseBillList(billFixture("list-119-hr"));
    expect(page.count).toBe(1);
    expect(page.skipped).toBe(0);
    expect(page.bills).toEqual([
      { id: "119-hr-101", congress: 119, billType: "hr", number: 101, updateDate: "2025-07-10", updateDateIncludingText: "2025-07-10T14:05:31Z" },
    ]);
  });

  it("keeps every Congress in the updated listing (the incremental filters) and reads the total", () => {
    const page = parseBillList(billFixture("list-updated"));
    expect(page.count).toBe(3);
    expect(page.bills.map((b) => b.id)).toEqual(["119-s-202", "118-hr-9999", "119-hres-55"]);
  });

  it("reads the laws listing the same way", () => {
    expect(parseBillList(billFixture("law-119")).bills.map((b) => b.id)).toEqual(["119-hr-101"]);
  });

  it("skips an unknown type, counting it", () => {
    const page = parseBillList({ bills: [{ congress: 119, type: "TREATY", number: "1", updateDate: "2025-01-01" }], pagination: { count: 1 } });
    expect(page).toMatchObject({ bills: [], skipped: 1, count: 1 });
  });

  it("refuses a page without bills, or a bill without its updateDate", () => {
    expect(() => parseBillList({ results: [] })).toThrow(BillParseError);
    expect(() => parseBillList({ bills: [{ congress: 119, type: "HR", number: "1" }] })).toThrow(/updateDate/);
  });
});

describe("parseBillItem", () => {
  it("reads a bill that became law", () => {
    const bill = parseBillItem(billFixture("bill-119-hr-101"));
    expect(bill).toEqual({
      id: "119-hr-101",
      congress: 119,
      billType: "hr",
      number: 101,
      title: "Synthetic Widgets Act",
      introducedDate: "2025-01-15",
      originChamber: "house",
      policyArea: "Commerce",
      sponsor: { bioguideId: "Q900001", firstName: "Avery", lastName: "Example", fullName: "Avery J. Example" },
      latestActionDate: "2025-07-04",
      latestActionText: "Became Public Law No: 119-901.",
      laws: ["Public Law 119-901"],
      apiUpdateDate: "2025-07-10T14:05:31.000Z",
      counts: { actions: 19, cosponsors: 3, cosponsorsIncludingWithdrawn: 4, committees: 2 },
    });
  });

  it("reads a vetoed Senate bill with no cosponsors", () => {
    const bill = parseBillItem(billFixture("bill-119-s-202"));
    expect(bill).toMatchObject({ id: "119-s-202", originChamber: "senate", laws: [], counts: { actions: 10, cosponsors: 0, cosponsorsIncludingWithdrawn: 0, committees: 1 } });
  });

  it("treats a missing cosponsors or committees container as empty", () => {
    expect(parseBillItem(billFixture("bill-119-hjres-7")).counts).toEqual({ actions: 3, cosponsors: 0, cosponsorsIncludingWithdrawn: 0, committees: 1 });
    expect(parseBillItem(billFixture("bill-119-hres-55")).counts.committees).toBe(0);
  });

  it("refuses an unknown type or a missing updateDate", () => {
    const item = billFixture("bill-119-hres-55") as { bill: Record<string, unknown> };
    expect(() => parseBillItem({ bill: { ...item.bill, type: "TREATY" } })).toThrow(/unknown bill type/);
    expect(() => parseBillItem({ bill: { ...item.bill, updateDate: undefined } })).toThrow(/updateDate/);
    expect(() => parseBillItem({})).toThrow(BillParseError);
  });
});

describe("actions", () => {
  const actions = (name: string) => parseActionsPage(billFixture(name)).actions;

  it("reads recorded votes as vote IDs, and House times", () => {
    const list = actions("bill-119-hr-101-actions");
    expect(list).toHaveLength(19);
    const housePassage = list.find((a) => a.code === "H37100")!;
    expect(housePassage).toMatchObject({ date: "2025-05-14", time: "15:44:02", sourceSystem: 2, type: "Floor" });
    expect(housePassage.recordedVotes).toEqual([{ chamber: "House", congress: 119, session: 1, rollNumber: 45, voteId: "h-119-1-45" }]);
    const senatePassage = list.find((a) => a.sourceSystem === 0 && a.recordedVotes.length > 0)!;
    expect(senatePassage.recordedVotes.map((v) => v.voteId)).toEqual(["s-119-1-88"]);
    expect(senatePassage.time).toBeNull();
  });

  it("stores them oldest first, numbered, with the word-for-word repeat once", () => {
    const { rows, duplicates } = orderActions(actions("bill-119-hr-101-actions"));
    expect(duplicates).toBe(1);
    expect(rows).toHaveLength(18);
    expect(rows.map((r) => r.seq)).toEqual([...Array(18).keys()]);
    expect(rows[0]).toMatchObject({ action_date: "2025-01-15", text: "Introduced in House", action_code: "1000" });
    expect(rows.at(-1)).toMatchObject({ action_date: "2025-07-04", action_code: "36000" });
    // Same day: Congress.gov's newest-first order reversed, so the rule passes before the bill is considered.
    const may14 = rows.filter((r) => r.action_date === "2025-05-14").map((r) => r.action_code);
    expect(may14).toEqual(["H1L220", "H30000", "8000", "H37100", "H38310"]);
    expect(rows.filter((r) => r.vote_ids).map((r) => r.vote_ids)).toEqual([["h-119-1-45"], ["h-119-1-45"], ["s-119-1-88"], ["s-119-1-88"]]);
  });

  it("keeps a list that's already oldest first", () => {
    const newestFirst = actions("bill-119-s-202-actions");
    const a = orderActions(newestFirst).rows;
    const b = orderActions([...newestFirst].reverse()).rows;
    expect(b).toEqual(a);
  });

  it("merges the roll calls of a repeated action", () => {
    const base: ParsedAction = { date: "2025-03-01", time: null, text: "Passed.", type: "Floor", code: "X", sourceSystem: 0, recordedVotes: [] };
    const vote = (roll: number) => ({ chamber: "Senate" as const, congress: 119, session: 1, rollNumber: roll, voteId: `s-119-1-${roll}` });
    const { rows, duplicates } = orderActions([{ ...base, recordedVotes: [vote(2)] }, { ...base, recordedVotes: [vote(1), vote(2)] }]);
    expect(duplicates).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.vote_ids?.sort()).toEqual(["s-119-1-1", "s-119-1-2"]);
  });

  it("treats a different source system as a different action", () => {
    const base: ParsedAction = { date: "2025-03-01", time: null, text: "Introduced", type: null, code: null, sourceSystem: 0, recordedVotes: [] };
    expect(orderActions([base, { ...base, sourceSystem: 9 }]).rows).toHaveLength(2);
  });

  it("refuses an action without a date or text, and an incomplete recorded vote", () => {
    expect(() => parseActionsPage({ actions: [{ text: "x" }] })).toThrow(/actionDate/);
    expect(() => parseActionsPage({ actions: [{ actionDate: "2025-01-01" }] })).toThrow(/text/);
    expect(() => parseActionsPage({ actions: [{ actionDate: "2025-01-01", text: "x", recordedVotes: [{ chamber: "House", congress: 119 }] }] })).toThrow(/recordedVote/);
    expect(() => parseActionsPage({})).toThrow(BillParseError);
  });

  it("rebuilds exactly what PR 6's actionsFromCongressGov makes from the API's actions", () => {
    for (const name of ["bill-119-s-202-actions", "bill-119-hres-55-actions", "bill-119-hjres-7-actions"]) {
      const raw = (billFixture(name) as { actions: CongressGovAction[] }).actions;
      const rows = orderActions(parseActionsPage({ actions: raw }).actions).rows;
      // Stored and read back in a different order: seq decides.
      expect(statusActionsFromRows([...rows].reverse()), name).toEqual(actionsFromCongressGov(raw));
    }
  });

  it("rebuilds the same list less the repeat when an action came twice", () => {
    const raw = (billFixture("bill-119-hr-101-actions") as { actions: CongressGovAction[] }).actions;
    const rebuilt = statusActionsFromRows(orderActions(parseActionsPage({ actions: raw }).actions).rows);
    const expected = actionsFromCongressGov(raw).filter((a, i, all) => i === 0 || JSON.stringify(a) !== JSON.stringify(all[i - 1]));
    expect(rebuilt).toEqual(expected);
  });

  it("reads a stored date that comes back as a Date", () => {
    const [row] = statusActionsFromRows([{ seq: 0, action_date: new Date("2025-01-15T00:00:00Z") as unknown as string, text: "x", action_code: null, source_system: 7, vote_ids: null }]);
    expect(row).toEqual({ date: "2025-01-15", text: "x", code: null, sourceSystem: { code: 7 }, recordedVotes: [] });
  });
});

describe("cosponsors", () => {
  it("reads them, with original and withdrawn flags", () => {
    const { cosponsors, count } = parseCosponsorsPage(billFixture("bill-119-hr-101-cosponsors"));
    expect(count).toBe(3);
    expect(cosponsors).toHaveLength(4);
    expect(cosponsors[0]).toEqual({ member: { bioguideId: "Q900002", firstName: "Jordan", lastName: "Sample", fullName: "Jordan Sample" }, sponsorshipDate: "2025-01-15", isOriginal: true, withdrawnDate: null });
    expect(cosponsors[3]).toMatchObject({ withdrawnDate: "2025-01-12", isOriginal: false });
  });

  it("keeps one row per member: the standing entry over a withdrawn one", () => {
    const rows = dedupeCosponsors(parseCosponsorsPage(billFixture("bill-119-hr-101-cosponsors")).cosponsors);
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

describe("committees", () => {
  it("flattens committee and subcommittee activities, dated in Eastern time", () => {
    const { committees, count } = parseCommitteesPage(billFixture("bill-119-hr-101-committees"));
    expect(count).toBe(1);
    expect(committees).toEqual([
      { committee_code: "hsif00", activity: "Reported by", activity_date: "2025-04-02" },
      { committee_code: "hsif00", activity: "Markup by", activity_date: "2025-03-20" },
      { committee_code: "hsif00", activity: "Referred to", activity_date: "2025-01-15" },
      // 02:15 UTC on Feb 12 is the evening of Feb 11 in Washington.
      { committee_code: "hsif14", activity: "Referred to", activity_date: "2025-02-11" },
    ]);
  });

  it("drops an activity listed twice", () => {
    const unit = { systemCode: "SSSY00", activities: [{ name: "Referred to", date: "2025-03-03T20:11:00Z" }, { name: "Referred to", date: "2025-03-03T21:00:00Z" }] };
    expect(parseCommitteesPage({ committees: [unit] }).committees).toEqual([{ committee_code: "sssy00", activity: "Referred to", activity_date: "2025-03-03" }]);
  });

  it("refuses a committee without a code or an activity without a date", () => {
    expect(() => parseCommitteesPage({ committees: [{ activities: [] }] })).toThrow(/systemCode/);
    expect(() => parseCommitteesPage({ committees: [{ systemCode: "x", activities: [{ name: "Referred to" }] }] })).toThrow(/date/);
  });
});

describe("dates", () => {
  it("reads days and instants", () => {
    expect(dayOf("2025-01-03")).toBe("2025-01-03");
    expect(dayOf("2025-01-04T03:00:00Z")).toBe("2025-01-03");
    expect(dayOf("nonsense")).toBeNull();
    expect(instantOf("2025-01-03")?.toISOString()).toBe("2025-01-03T00:00:00.000Z");
    expect(instantOf("2025-01-03T08:06:04Z")?.toISOString()).toBe("2025-01-03T08:06:04.000Z");
    expect(hasTime("2025-01-03")).toBe(false);
    expect(hasTime("2025-01-03T08:06:04Z")).toBe(true);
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
  const listed = (updateDate: string, withText: string | null = null) => ({ updateDate, updateDateIncludingText: withText });

  it("reads a bill never read", () => {
    expect(needsFetch(listed("2025-06-01"), undefined, null)).toBe(true);
    expect(needsFetch(listed("2025-06-01"), { apiUpdateDate: null, fetchedAt: null }, null)).toBe(true);
  });

  it("skips a bill read since the pass started, whatever the listing says", () => {
    const stored = { apiUpdateDate: at("2025-06-01T00:00:00Z"), fetchedAt: at("2025-11-01T10:00:00Z") };
    expect(needsFetch(listed("2025-11-01", "2025-11-01T11:00:00Z"), stored, at("2025-11-01T09:00:00Z"))).toBe(false);
  });

  it("compares a timestamped updateDateIncludingText with when it was read, with a clock margin", () => {
    const stored = { apiUpdateDate: at("2025-06-01T00:00:00Z"), fetchedAt: at("2025-07-01T12:00:00Z") };
    expect(needsFetch(listed("2025-07-01", "2025-07-01T13:00:00Z"), stored, null)).toBe(true);
    expect(needsFetch(listed("2025-07-01", "2025-07-01T11:58:00Z"), stored, null)).toBe(true); // within 5 minutes
    expect(needsFetch(listed("2025-07-01", "2025-07-01T11:50:00Z"), stored, null)).toBe(false);
  });

  it("compares a timestamped updateDate with the stored one", () => {
    const stored = { apiUpdateDate: at("2025-07-01T12:00:00Z"), fetchedAt: at("2025-07-01T12:01:00Z") };
    expect(needsFetch(listed("2025-07-01T12:00:00Z"), stored, null)).toBe(false);
    expect(needsFetch(listed("2025-07-02T08:00:00Z"), stored, null)).toBe(true);
  });

  it("reads again a bare-date update unless the copy was read after that day was over", () => {
    const readDuring = { apiUpdateDate: at("2025-07-01T10:00:00Z"), fetchedAt: at("2025-07-01T18:00:00Z") };
    const readAfter = { apiUpdateDate: at("2025-07-01T10:00:00Z"), fetchedAt: at("2025-07-02T07:00:00Z") };
    expect(needsFetch(listed("2025-07-01"), readDuring, null)).toBe(true);
    expect(needsFetch(listed("2025-07-01"), readAfter, null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// PR 6's adapter, copied from packages/sync/src/bills/status.ts (local/pr6-status, c46e815), so
// this test holds the stored rows to it before both land. Replace with an import once PR 6 merges.
interface CongressGovAction {
  actionDate: string;
  text: string;
  actionCode?: string | null;
  type?: string | null;
  sourceSystem?: { code: number; name?: string } | null;
  recordedVotes?: ReadonlyArray<{ chamber: string; congress: number; sessionNumber: number; rollNumber: number }> | null;
}

function actionsFromCongressGov(items: readonly CongressGovAction[]) {
  return items
    .map((item) => ({
      date: item.actionDate,
      text: item.text,
      code: item.actionCode ?? null,
      sourceSystem: item.sourceSystem ?? null,
      recordedVotes: (item.recordedVotes ?? []).map((v) => ({ chamber: v.chamber, congress: v.congress, session: v.sessionNumber, rollNumber: v.rollNumber })),
    }))
    .reverse();
}

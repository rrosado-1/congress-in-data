/**
 * Storing a bill: one transaction, idempotent, never older over newer, stubs for unknown members.
 * The SQL side (constraints, reconcile_vote_bills) is tested against Postgres in supabase/tests/bills.sql.
 */
import { describe, expect, it } from "vitest";
import { dedupeCosponsors, orderActions, parseActionsPage, parseBillItem, parseCommitteesPage, parseCosponsorsPage } from "../src/bills/parse.js";
import { fetchStates, storeBill, storedCount, stubRows, type FetchedBill } from "../src/bills/store.js";
import { FakeBillsDb, billFixture, fromPgTextArray } from "./fake-bills.js";

function hr101(updateDate?: string): FetchedBill {
  const item = billFixture("synthetic/bill-119-hr-101") as { bill: Record<string, unknown> };
  return {
    bill: parseBillItem(updateDate ? { bill: { ...item.bill, updateDate } } : item),
    actions: orderActions(parseActionsPage(billFixture("synthetic/bill-119-hr-101-actions")).actions).rows,
    cosponsors: dedupeCosponsors(parseCosponsorsPage(billFixture("synthetic/bill-119-hr-101-cosponsors")).cosponsors),
    committees: parseCommitteesPage(billFixture("synthetic/bill-119-hr-101-committees")).committees,
  };
}

const T1 = new Date("2025-07-11T00:00:00Z");
const T2 = new Date("2025-07-12T00:00:00Z");

describe("storeBill", () => {
  it("writes the bill and its lists in one transaction", async () => {
    const db = new FakeBillsDb();
    db.members = new Set(["Q900001", "Q900002", "Q900003"]);
    expect(await storeBill(db.sql(), hr101(), T1)).toBe("written");
    expect(db.transactions).toBe(1);
    const bill = db.bills.get("119-hr-101")!;
    expect(bill).toMatchObject({ congress: 119, bill_type: "hr", number: 101, sponsor_id: "Q900001", cosponsor_count: 3, origin_chamber: "house", fetched_at: T1 });
    expect(fromPgTextArray(bill.laws)).toEqual(["Public Law 119-901"]);
    expect(bill.api_update_date?.toISOString()).toBe("2025-07-10T14:05:31.000Z");

    const actions = db.actions.get("119-hr-101")!;
    expect(actions).toHaveLength(18);
    expect(actions.map((a) => a.seq)).toEqual([...Array(18).keys()]);
    const voted = actions.filter((a) => a.vote_ids !== null).map((a) => fromPgTextArray(a.vote_ids as string));
    expect(voted).toEqual([["h-119-1-45"], ["h-119-1-45"], ["s-119-1-88"], ["s-119-1-88"]]);
    expect(db.cosponsors.get("119-hr-101")!.map((c) => [c.bioguide_id, c.is_original, c.withdrawn_date])).toEqual([
      ["Q900002", true, null],
      ["Q900003", true, null],
      ["Q900099", false, null],
    ]);
    expect(db.committees.get("119-hr-101")).toHaveLength(4);
  });

  it("adds a stub for a cosponsor congress-legislators doesn't list, dated at the epoch, and leaves real members alone", async () => {
    const db = new FakeBillsDb();
    db.members = new Set(["Q900001", "Q900002", "Q900003"]);
    await storeBill(db.sql(), hr101(), T1);
    expect([...db.stubs.keys()]).toEqual(["Q900099"]);
    expect(db.stubs.get("Q900099")).toEqual({ bioguide_id: "Q900099", first_name: "Quinn", last_name: "Newcomer", full_name: "Quinn Newcomer", is_stub: true, updated_at: new Date(0) });
    expect(db.queries.some((q) => q.startsWith("insert into members ? on conflict (bioguide_id) do nothing"))).toBe(true);
  });

  it("lists the sponsor and each cosponsor once among the stub candidates, sorted by bioguide ID", () => {
    expect(stubRows(hr101()).map((r) => r.bioguide_id)).toEqual(["Q900001", "Q900002", "Q900003", "Q900099"]);
    // Whatever order Congress.gov lists them in, so concurrent bills lock member rows in one order.
    const shuffled = { ...hr101(), cosponsors: [...hr101().cosponsors].reverse() };
    expect(stubRows(shuffled).map((r) => r.bioguide_id)).toEqual(["Q900001", "Q900002", "Q900003", "Q900099"]);
  });

  it("is idempotent: storing the same copy again replaces the lists instead of adding to them", async () => {
    const db = new FakeBillsDb();
    await storeBill(db.sql(), hr101(), T1);
    await storeBill(db.sql(), hr101(), T2);
    expect(db.actions.get("119-hr-101")).toHaveLength(18);
    expect(db.cosponsors.get("119-hr-101")).toHaveLength(3);
    expect(db.committees.get("119-hr-101")).toHaveLength(4);
    expect(db.bills.get("119-hr-101")!.fetched_at).toEqual(T2);
  });

  it("never writes an older copy over a newer one, and leaves its lists alone", async () => {
    const db = new FakeBillsDb();
    await storeBill(db.sql(), hr101("2025-08-01T00:00:00Z"), T1);
    const older = hr101("2025-07-10T14:05:31Z");
    older.actions = older.actions.slice(0, 2);
    expect(await storeBill(db.sql(), older, T2)).toBe("stale");
    expect(db.bills.get("119-hr-101")!.api_update_date?.toISOString()).toBe("2025-08-01T00:00:00.000Z");
    expect(db.bills.get("119-hr-101")!.fetched_at).toEqual(T1);
    expect(db.actions.get("119-hr-101")).toHaveLength(18);
  });

  it("stores a real bill with no cosponsors, and its repeated action once", async () => {
    const db = new FakeBillsDb();
    const fetched: FetchedBill = {
      bill: parseBillItem(billFixture("real/bill-119-hres-9")),
      actions: orderActions(parseActionsPage(billFixture("real/bill-119-hres-9-actions")).actions).rows,
      cosponsors: [],
      committees: [],
    };
    expect(await storeBill(db.sql(), fetched, T1)).toBe("written");
    expect(db.actions.get("119-hres-9")).toHaveLength(2);
    expect(db.cosponsors.get("119-hres-9")).toBeUndefined();
    expect(db.queries.filter((q) => q.startsWith("insert into bill_cosponsors"))).toHaveLength(0);
    expect(db.queries.filter((q) => q === "delete from bill_cosponsors where bill_id = ?")).toHaveLength(1);
  });

  it("stores a real bill that became law, Senate actions under source system 0", async () => {
    const db = new FakeBillsDb();
    const fetched: FetchedBill = {
      bill: parseBillItem(billFixture("real/bill-119-hr-8552")),
      actions: orderActions(parseActionsPage(billFixture("real/bill-119-hr-8552-actions")).actions).rows,
      cosponsors: dedupeCosponsors(parseCosponsorsPage(billFixture("real/bill-119-hr-8552-cosponsors")).cosponsors),
      committees: parseCommitteesPage(billFixture("real/bill-119-hr-8552-committees")).committees,
    };
    expect(await storeBill(db.sql(), fetched, T1)).toBe("written");
    expect(fromPgTextArray(db.bills.get("119-hr-8552")!.laws)).toEqual(["Public Law 119-149"]);
    expect(db.bills.get("119-hr-8552")).toMatchObject({ sponsor_id: "L000603", cosponsor_count: 5 });
    const actions = db.actions.get("119-hr-8552")!;
    expect(actions).toHaveLength(23);
    expect(actions.filter((a) => a.source_system === 0).map((a) => a.text)).toEqual([
      "Received in the Senate, read twice.",
      expect.stringMatching(/^Passed Senate without amendment by Voice Vote/),
      "Message on Senate action sent to the House.",
    ]);
    expect(fromPgTextArray(actions.find((a) => String(a.text).startsWith("Referred to the Subcommittee"))!.committee_codes as string)).toEqual(["hsvr09"]);
    expect(actions[0]!.committee_codes).toBeNull();
    expect(db.cosponsors.get("119-hr-8552")).toHaveLength(5);
    expect(db.committees.get("119-hr-8552")).toHaveLength(5);
  });

  it("writes a long actions list in chunks of 500", async () => {
    const db = new FakeBillsDb();
    const fetched = hr101();
    const one = fetched.actions[0]!;
    fetched.actions = Array.from({ length: 1_201 }, (_, seq) => ({ ...one, seq, text: `action ${seq}` }));
    await storeBill(db.sql(), fetched, T1);
    expect(db.queries.filter((q) => q === "insert into bill_actions ?")).toHaveLength(3);
    expect(db.actions.get("119-hr-101")).toHaveLength(1_201);
  });

  it("rolls the whole bill back when a list is refused", async () => {
    const db = new FakeBillsDb();
    await storeBill(db.sql(), hr101("2025-07-01T00:00:00Z"), T1);
    db.failOn = (text) => text === "insert into bill_committees ?";
    await expect(storeBill(db.sql(), hr101("2025-08-01T00:00:00Z"), T2)).rejects.toThrow(/refused/);
    expect(db.bills.get("119-hr-101")!.api_update_date?.toISOString()).toBe("2025-07-01T00:00:00.000Z");
    expect(db.committees.get("119-hr-101")).toHaveLength(4);
  });
});

describe("fetchStates and storedCount", () => {
  it("reports what's stored for the listed IDs", async () => {
    const db = new FakeBillsDb();
    await storeBill(db.sql(), hr101(), T1);
    const states = await fetchStates(db.sql(), ["119-hr-101", "119-hr-102"]);
    expect([...states.keys()]).toEqual(["119-hr-101"]);
    expect(states.get("119-hr-101")).toEqual({ apiUpdateDate: new Date("2025-07-10T14:05:31Z"), fetchedAt: T1 });
    expect(await fetchStates(db.sql(), [])).toEqual(new Map());
    expect(await storedCount(db.sql(), 119, "hr")).toBe(1);
    expect(await storedCount(db.sql(), 119, "s")).toBe(0);
  });
});

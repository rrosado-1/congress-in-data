/**
 * The stored status: written with the actions in storeBill's transaction, recomputed over every
 * stored bill with no requests, and held to Congress.gov's /law list. The SQL side (the new
 * columns' constraints) is tested against Postgres in supabase/tests/bills.sql.
 */
import { describe, expect, it } from "vitest";
import { createBillApi } from "../src/bills/api.js";
import { votePassed, unmappedPattern, UnmappedCounter, MAX_UNMAPPED_STORED } from "../src/bills/derive.js";
import { briefBillStats, emptyBillStats, processBills } from "../src/bills/ingest.js";
import { orderActions, parseActionsPage, parseBillItem, parseBillList, type BillActionRow } from "../src/bills/parse.js";
import { checkLaws, recomputeBillStatuses } from "../src/bills/status-run.js";
import { storeBill, type FetchedBill } from "../src/bills/store.js";
import {
  FakeBillsDb,
  FakeCongressGov,
  REAL_BILLS,
  billContext,
  billFixture,
  fixtureBillRoutes,
  fromPgTextArray,
  listEntry,
  listingRoute,
  syntheticBill,
} from "./fake-bills.js";

const T1 = new Date("2026-12-02T08:00:00Z");

function realBill(type: string, number: number): FetchedBill {
  return {
    bill: parseBillItem(billFixture(`real/bill-119-${type}-${number}`)),
    actions: orderActions(parseActionsPage(billFixture(`real/bill-119-${type}-${number}-actions`)).actions).rows,
    cosponsors: [],
    committees: [],
  };
}

/** A made-up House bill whose last action no pattern places without its roll call's stored result. */
function undecidedBill(number = 900): FetchedBill {
  const item = billFixture("real/bill-119-hres-9") as { bill: Record<string, unknown> };
  const bill = parseBillItem({ bill: { ...item.bill, type: "HR", number: String(number), title: "Fictional Widgets Act", laws: [] } });
  const rows: BillActionRow[] = [
    { seq: 0, action_date: "2025-03-01", action_time: null, source_system: 9, action_code: "Intro-H", type: "IntroReferral", text: "Introduced in House", vote_ids: null, committee_codes: null },
    { seq: 1, action_date: "2025-03-01", action_time: null, source_system: 2, action_code: "H11100", type: "IntroReferral", text: "Referred to the House Committee on Widgets.", vote_ids: null, committee_codes: null },
    {
      seq: 2, action_date: "2025-04-01", action_time: null, source_system: 2, action_code: "H37300", type: "Floor",
      text: "On motion to suspend the rules and pass the bill, as amended (Roll no. 300).", vote_ids: ["h-119-1-300"], committee_codes: null,
    },
    { seq: 3, action_date: "2025-04-02", action_time: null, source_system: 2, action_code: null, type: "Floor", text: "Measure transmogrified by unanimous consent.", vote_ids: null, committee_codes: null },
  ];
  return { bill, actions: rows, cosponsors: [], committees: [] };
}

describe("votePassed", () => {
  it("reads the results the House Clerk and senate.gov give", () => {
    const cases: [string | null, boolean | null][] = [
      ["Passed", true],
      ["Failed", false],
      ["Agreed to", true],
      ["Not Agreed to", false],
      ["Bill Passed", true],
      ["Joint Resolution Defeated", false],
      ["Resolution Agreed to", true],
      ["Cloture on the Motion to Proceed Agreed to", true],
      ["Cloture Motion Rejected", false],
      ["Veto Sustained", false],
      ["Veto Overridden", true],
      ["Nomination Confirmed", true],
      ["Johnson (LA)", null],
      ["Guilty", null],
      ["", null],
      [null, null],
    ];
    for (const [result, passed] of cases) expect(votePassed(result), String(result)).toBe(passed);
  });
});

describe("storeBill and the status", () => {
  const expected: Record<string, [string, string, string]> = {
    "119-hr-8552": ["became_law", "2026-11-23", "ENACTED:SIGNED"],
    "119-s-5": ["became_law", "2025-01-29", "ENACTED:SIGNED"],
    "119-hjres-1": ["failed", "2026-09-02", "PROV_KILL:SUSPENSIONFAILED"],
    "119-hres-9": ["referred", "2025-01-03", "REFERRED"],
  };

  it("writes each real bill's status in the transaction that writes its actions", async () => {
    for (const [type, number] of REAL_BILLS) {
      const db = new FakeBillsDb();
      const fetched = realBill(type, number);
      expect(await storeBill(db.sql(), fetched, T1)).toBe("written");
      expect(db.transactions).toBe(1);
      const b = db.bills.get(fetched.bill.id)!;
      const [stage, date, detail] = expected[fetched.bill.id]!;
      expect(b, fetched.bill.id).toMatchObject({ status_stage: stage, status_date: date, status_detail: detail, status_unmapped: null });
      // status_seq names the action that set the stage, and that action's date is status_date.
      const row = db.actions.get(fetched.bill.id)!.find((a) => a.seq === b.status_seq)!;
      expect(row.action_date).toBe(date);
      // After the actions, inside the transaction.
      const order = (re: RegExp) => db.queries.findIndex((q) => re.test(q));
      expect(order(/^update bills set status_stage/)).toBeGreaterThan(order(/^insert into bill_actions/));
    }
  });

  it("rolls the whole bill back when the status can't be written", async () => {
    const db = new FakeBillsDb();
    db.failOn = (text) => text.startsWith("update bills set status_stage");
    await expect(storeBill(db.sql(), realBill("s", 5), T1)).rejects.toThrow(/refused/);
    expect(db.bills.size).toBe(0);
    expect(db.actions.size).toBe(0);
  });

  it("writes no status for a stale copy", async () => {
    const db = new FakeBillsDb();
    const newer = realBill("hres", 9);
    await storeBill(db.sql(), newer, T1);
    const older = realBill("hres", 9);
    older.bill = { ...older.bill, apiUpdateDate: "2020-01-01T00:00:00.000Z" };
    const updates = () => db.queries.filter((q) => q.startsWith("update bills set status_stage")).length;
    const before = updates();
    expect(await storeBill(db.sql(), older, T1)).toBe("stale");
    expect(updates()).toBe(before);
  });

  it("uses a stored roll call's result, and stores what it can't place", async () => {
    const db = new FakeBillsDb();
    const statuses: unknown[] = [];
    await storeBill(db.sql(), undecidedBill(), T1, { onStatus: (s) => statuses.push(s) });
    let b = db.bills.get("119-hr-900")!;
    expect(b).toMatchObject({ status_stage: "referred", status_seq: 1 });
    expect(fromPgTextArray(b.status_unmapped)).toEqual([
      "On motion to suspend the rules and pass the bill, as amended (Roll no. 300).",
      "Measure transmogrified by unanimous consent.",
    ]);
    expect(statuses).toHaveLength(1);

    db.votes.set("h-119-1-300", "Passed");
    await storeBill(db.sql(), undecidedBill(), T1);
    b = db.bills.get("119-hr-900")!;
    expect(b).toMatchObject({ status_stage: "passed_one_chamber", status_detail: "PASS_OVER:HOUSE", status_date: "2025-04-01", status_seq: 2 });
    expect(fromPgTextArray(b.status_unmapped)).toEqual(["Measure transmogrified by unanimous consent."]);
  });

  it("keeps at most twenty unmapped texts per bill, each cut to 500 characters", async () => {
    const db = new FakeBillsDb();
    const fetched = undecidedBill();
    const long = "Measure transmogrified " + "very ".repeat(200) + "much.";
    fetched.actions = [
      ...fetched.actions.slice(0, 2),
      ...Array.from({ length: 25 }, (_, i): BillActionRow => ({ seq: i + 2, action_date: "2025-04-02", action_time: null, source_system: 2, action_code: null, type: null, text: `${long} ${i}`, vote_ids: null, committee_codes: null })),
    ];
    await storeBill(db.sql(), fetched, T1);
    const stored = fromPgTextArray(db.bills.get("119-hr-900")!.status_unmapped)!;
    expect(stored).toHaveLength(MAX_UNMAPPED_STORED);
    expect(Math.max(...stored.map((t) => t.length))).toBe(500);
  });

  it("counts unmapped actions in the run's bill stats", async () => {
    const db = new FakeBillsDb();
    // A synthetic bill with two actions no pattern places, beside two real ones.
    const odd = syntheticBill(119, "hr", 901) as Record<string, { bill?: Record<string, unknown>; actions?: unknown[]; pagination?: unknown }>;
    odd["/bill/119/hr/901"]!.bill!.actions = { count: 3 };
    odd["/bill/119/hr/901/actions"] = {
      actions: [
        { actionDate: "2025-06-03", text: "Measure retransmogrified.", sourceSystem: { code: 2, name: "House floor actions" } },
        { actionDate: "2025-06-02", text: "Measure transmogrified by unanimous consent.", sourceSystem: { code: 2, name: "House floor actions" } },
        ...(odd["/bill/119/hr/901/actions"]!.actions as unknown[]),
      ],
      pagination: { count: 3 },
    };
    const web = new FakeCongressGov({ ...fixtureBillRoutes("real", 119, "s", 5), ...fixtureBillRoutes("real", 119, "hres", 9), ...odd });
    const ctx = billContext(db, web);
    const stats = emptyBillStats();
    const listed = parseBillList({ bills: [listEntry(119, "s", 5), listEntry(119, "hres", 9), listEntry(119, "hr", 901)], pagination: { count: 3 } }).bills;
    await processBills(ctx, createBillApi(ctx), listed, stats, { since: null });
    expect(stats).toMatchObject({ written: 3, failed: [], unmappedBills: 1, unmappedActions: 2 });
    expect(briefBillStats(stats)).toMatchObject({ unmappedBills: 1, unmappedActions: 2 });
    expect(db.bills.get("119-s-5")!.status_stage).toBe("became_law");
    expect(db.bills.get("119-hr-901")!.status_stage).toBe("introduced");
  });
});

describe("recomputeBillStatuses", () => {
  async function stored() {
    const db = new FakeBillsDb();
    for (const [type, number] of REAL_BILLS) await storeBill(db.sql(), realBill(type, number), T1);
    await storeBill(db.sql(), undecidedBill(), T1);
    return db;
  }

  it("writes only the bills whose status changed, in batches, and reports stages and unmapped wordings", async () => {
    const db = await stored();
    Object.assign(db.bills.get("119-s-5")!, { status_stage: "passed_both", status_detail: "PASSED:BILL" });
    Object.assign(db.bills.get("119-hres-9")!, { status_stage: null, status_date: null, status_detail: null, status_seq: null });
    db.votes.set("h-119-1-300", "Failed");
    const changed: string[] = [];
    const summary = await recomputeBillStatuses(db.sql(), { batchSize: 2, onChanged: (id) => changed.push(id) });
    expect(summary).toMatchObject({
      bills: 5,
      changed: 3,
      byStage: { became_law: 2, failed: 2, referred: 1 },
      unmapped: { bills: 1, actions: 1, top: [{ text: "Measure transmogrified by unanimous consent.", bills: 1 }] },
    });
    expect(changed.sort()).toEqual(["119-hr-900", "119-hres-9", "119-s-5"]);
    expect(db.statusBatches).toBe(2);
    expect(db.bills.get("119-s-5")).toMatchObject({ status_stage: "became_law", status_detail: "ENACTED:SIGNED", status_date: "2025-01-29" });
    expect(db.bills.get("119-hres-9")).toMatchObject({ status_stage: "referred", status_date: "2025-01-03" });
    expect(db.bills.get("119-hr-900")).toMatchObject({ status_stage: "failed", status_seq: 2 });

    // Nothing left to change; no Congress.gov involved at all.
    const again = await recomputeBillStatuses(db.sql());
    expect(again.changed).toBe(0);
    expect(db.statusBatches).toBe(2);
  });

  it("for the nightly, redoes only bills whose actions cite a roll call", async () => {
    const db = await stored();
    db.votes.set("h-119-1-300", "Passed");
    const summary = await recomputeBillStatuses(db.sql(), { citingVotes: true });
    // S. 5 and H.J.Res. 1 cite roll calls, and so does the made-up bill; H.R. 8552 and H.Res. 9 don't.
    expect(summary).toMatchObject({ bills: 3, changed: 1, changedIds: ["119-hr-900"] });
    expect(db.bills.get("119-hr-900")!.status_stage).toBe("passed_one_chamber");
  });

  it("reads each batch from one read-only snapshot", async () => {
    const db = await stored();
    await recomputeBillStatuses(db.sql(), { batchSize: 2 });
    expect(db.beginOptions.filter((o) => o !== null)).toEqual(Array(3).fill("isolation level repeatable read read only"));
  });

  it("keeps the newer status when storeBill stores the bill again between the read and the write", async () => {
    // The reviewer's case: the recompute reads an early copy of H.R. 8552 (3 actions, no status),
    // a sync stores it again with every action and its law, then the recompute writes.
    const db = new FakeBillsDb();
    const full = realBill("hr", 8552);
    const early: FetchedBill = { ...full, bill: { ...full.bill, laws: [], apiUpdateDate: "2025-01-01T00:00:00Z" }, actions: full.actions.slice(0, 3) };
    await storeBill(db.sql(), early, T1);
    Object.assign(db.bills.get("119-hr-8552")!, { status_stage: null, status_date: null, status_detail: null, status_seq: null });
    let restored = false;
    db.beforeAnswer = async (text) => {
      if (restored || !text.startsWith("update bills set status_stage = v.stage")) return;
      restored = true;
      expect(await storeBill(db.sql(), full, new Date("2026-12-02T09:00:00Z"))).toBe("written");
    };
    const changed: string[] = [];
    const summary = await recomputeBillStatuses(db.sql(), { onChanged: (id) => changed.push(id) });
    expect(restored).toBe(true);
    expect(summary).toMatchObject({ bills: 1, changed: 0, skipped: 1, changedIds: [] });
    expect(changed).toEqual([]);
    expect(db.bills.get("119-hr-8552")).toMatchObject({ status_stage: "became_law", status_detail: "ENACTED:SIGNED", status_seq: 19 });
    expect(fromPgTextArray(db.bills.get("119-hr-8552")!.laws)).toEqual(full.bill.laws);
  });

  it("goes on past a bill whose status can't be derived, counting it and leaving its status as stored", async () => {
    const db = await stored();
    db.votes.set("h-119-1-300", "Failed");
    Object.assign(db.bills.get("119-s-5")!, { status_stage: "passed_both", status_detail: "PASSED:BILL" });
    // A stored vote ID that isn't h-/s-congress-session-roll makes this bill's derivation throw.
    db.actions.get("119-hres-9")![0]!.vote_ids = '{"bogus"}';
    const before = { ...db.bills.get("119-hres-9")! };
    const summary = await recomputeBillStatuses(db.sql());
    expect(summary).toMatchObject({ bills: 5, failed: 1, failedIds: ["119-hres-9"], changed: 2 });
    expect(db.bills.get("119-hres-9")).toEqual(before);
    expect(db.bills.get("119-s-5")!.status_stage).toBe("became_law");
  });

  it("can be limited to one Congress", async () => {
    const db = await stored();
    expect((await recomputeBillStatuses(db.sql(), { congress: 118 })).bills).toBe(0);
    expect((await recomputeBillStatuses(db.sql(), { congress: 119 })).bills).toBe(5);
  });
});

describe("unmapped wordings", () => {
  it("fold numbers and Record citations so one wording counts once", () => {
    expect(unmappedPattern("Measure transmogrified on Roll no. 45. (CR H123-125)")).toBe("Measure transmogrified on Roll no. #.");
    const counter = new UnmappedCounter();
    counter.add(["Measure transmogrified on Roll no. 45.", "Measure transmogrified on Roll no. 46."]);
    counter.add(["Measure transmogrified on Roll no. 47."]);
    counter.add([]);
    expect(counter.tally()).toEqual({ bills: 2, actions: 3, top: [{ text: "Measure transmogrified on Roll no. #.", bills: 2 }] });
  });
});

describe("checkLaws", () => {
  it("reports listed laws that are stored at another stage, and those not stored, in one request per page", async () => {
    const db = new FakeBillsDb();
    await storeBill(db.sql(), realBill("hr", 8552), T1);
    await storeBill(db.sql(), realBill("hres", 9), T1);
    // The real /law/119 page's five laws, plus H.Res. 9 standing in for a law stored before it was signed.
    const page = billFixture("real/law-119") as { bills: Record<string, unknown>[] };
    const entries = [...page.bills, listEntry(119, "hres", 9)];
    const web = new FakeCongressGov({ "/law/119": listingRoute(() => entries) });
    const ctx = billContext(db, web);
    const check = await checkLaws(ctx, createBillApi(ctx), 119);
    expect(check).toEqual({
      congress: 119,
      listed: 6,
      notBecameLaw: 1,
      notBecameLawIds: [{ id: "119-hres-9", stage: "referred" }],
      notStored: 4,
      notStoredIds: ["119-hr-10159", "119-hr-1550", "119-hr-4930", "119-hr-8352"],
      requests: 1,
    });
    expect(ctx.summary.law_check).toBe(check);
    expect(web.count("/law/119")).toBe(1);
  });

  it("pages through a list longer than 250", async () => {
    const db = new FakeBillsDb();
    const entries = Array.from({ length: 260 }, (_, i) => listEntry(119, "hr", i + 1));
    const web = new FakeCongressGov({ "/law/119": listingRoute(() => entries) });
    const ctx = billContext(db, web);
    const check = await checkLaws(ctx, createBillApi(ctx), 119);
    expect(check).toMatchObject({ listed: 260, notStored: 260, requests: 2 });
  });
});

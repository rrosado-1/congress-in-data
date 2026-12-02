/**
 * deriveBillStatus on the four real Congress.gov bills (fixtures/congress-gov/bills/real/), read
 * both ways it will be fed: straight from the API through actionsFromCongressGov, and back from
 * stored bill_actions rows through actionsFromRows (PR 5's statusActionsFromRows plus committees).
 */
import { describe, expect, it } from "vitest";
import { actionsFromRows } from "../src/bills/derive.js";
import { orderActions, parseActionsPage, parseBillItem } from "../src/bills/parse.js";
import { actionsFromCongressGov, deriveBillStatus, type BillAction, type CongressGovAction } from "../src/bills/status.js";
import { REAL_BILLS, billFixture } from "./fake-bills.js";

const EXPECTED: Record<string, { stage: string; date: string; detail: string; setBy: string; setBySourceSystem: number }> = {
  "hr-8552": { stage: "became_law", date: "2026-11-23", detail: "ENACTED:SIGNED", setBy: "Signed by President.", setBySourceSystem: 9 },
  "s-5": { stage: "became_law", date: "2025-01-29", detail: "ENACTED:SIGNED", setBy: "Signed by President.", setBySourceSystem: 9 },
  // H.J.Res. 1 proposes a constitutional amendment; the suspension vote fell short of two-thirds.
  "hjres-1": { stage: "failed", date: "2026-09-02", detail: "PROV_KILL:SUSPENSIONFAILED", setBy: "Failed of passage/not agreed to in House", setBySourceSystem: 9 },
  "hres-9": { stage: "referred", date: "2025-01-03", detail: "REFERRED", setBy: "Referred to the House Committee on Foreign Affairs.", setBySourceSystem: 2 },
};

function load(type: string, number: number) {
  const bill = parseBillItem(billFixture(`real/bill-119-${type}-${number}`));
  const raw = (billFixture(`real/bill-119-${type}-${number}-actions`) as { actions: CongressGovAction[] }).actions;
  return { bill, raw };
}

function derive(bill: ReturnType<typeof parseBillItem>, actions: BillAction[], laws = bill.laws) {
  return deriveBillStatus({ billType: bill.billType, number: bill.number, title: bill.title ?? undefined, laws, actions });
}

describe("status of the real bills", () => {
  for (const [type, number] of REAL_BILLS) {
    const key = `${type}-${number}`;
    const want = EXPECTED[key]!;

    it(`${key}: from the API response`, () => {
      const { bill, raw } = load(type, number);
      const actions = actionsFromCongressGov(raw);
      const status = derive(bill, actions);
      expect(status).toMatchObject({ stage: want.stage, date: want.date, detail: want.detail, unmapped: [] });
      const setBy = actions[status.actionIndex!]!;
      expect(setBy.text.startsWith(want.setBy)).toBe(true);
      expect(setBy.sourceSystem?.code).toBe(want.setBySourceSystem);
    });

    it(`${key}: from stored rows, the same answer`, () => {
      const { bill, raw } = load(type, number);
      const rows = orderActions(parseActionsPage({ actions: raw }).actions).rows;
      const actions = actionsFromRows([...rows].reverse());
      const status = derive(bill, actions);
      expect(status).toMatchObject({ stage: want.stage, date: want.date, detail: want.detail, unmapped: [] });
      // actionIndex counts rows in seq order, so the stored status_seq is that row's seq.
      const row = [...rows].sort((a, b) => a.seq - b.seq)[status.actionIndex!]!;
      expect(row.text.startsWith(want.setBy)).toBe(true);
      expect(row.source_system).toBe(want.setBySourceSystem);
    });

    it(`${key}: the actions alone give the stage, without the laws list`, () => {
      const { bill, raw } = load(type, number);
      expect(derive(bill, actionsFromCongressGov(raw), []).stage).toBe(want.stage);
    });
  }

  it("merges the Senate's code-less records with the Library of Congress copies", () => {
    // Without the code filled in, S. 5's Senate passage would count twice and come out unmapped
    // or as a second-chamber vote; with it, the step is one vote.
    const { raw } = load("s", 5);
    const senate = actionsFromCongressGov(raw).filter((a) => a.sourceSystem?.name === "Senate");
    expect(senate.length).toBeGreaterThan(0);
    expect(senate.every((a) => a.sourceSystem?.code === 0)).toBe(true);
  });

  it("agrees with a stored roll call result for H.J.Res. 1's vote", () => {
    const { bill, raw } = load("hjres", 1);
    const actions = actionsFromCongressGov(raw);
    const status = deriveBillStatus({ billType: bill.billType, number: bill.number, title: bill.title ?? undefined, actions, rollCallResults: { "h-119-2-293": false } });
    expect(status.detail).toBe("PROV_KILL:SUSPENSIONFAILED");
  });
});

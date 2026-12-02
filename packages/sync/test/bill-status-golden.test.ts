import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { actionsFromCongressGov, deriveBillStatus, type BillStage, type BillType, type CongressGovAction } from "../src/bills/status.js";

/**
 * The golden set: realistic bills with known outcomes, one per path through the stage machine.
 * Each entry holds Congress.gov-shaped actions (newest first) or an actionsFile pointing at a saved
 * Congress.gov actions response, so real fixtures can replace synthetic ones as PR 5 saves them.
 */
interface GoldenBill {
  id: string;
  description: string;
  billType: BillType;
  number?: number;
  title?: string;
  laws?: unknown[];
  rollCallResults?: Record<string, boolean>;
  actions?: CongressGovAction[];
  actionsFile?: string;
  expect: {
    stage: BillStage;
    date: string;
    detail?: string;
    setBy?: string;
    setBySourceSystem?: number;
    unmapped?: string[];
  };
}

const read = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8");
const golden = JSON.parse(read("bills/golden.json")) as { bills: GoldenBill[] };

function apiActions(bill: GoldenBill): CongressGovAction[] {
  if (bill.actionsFile) return (JSON.parse(read(bill.actionsFile)) as { actions: CongressGovAction[] }).actions;
  return bill.actions ?? [];
}

describe("golden bills", () => {
  it("covers about forty bills with unique IDs", () => {
    expect(golden.bills.length).toBeGreaterThanOrEqual(40);
    expect(new Set(golden.bills.map((b) => b.id)).size).toBe(golden.bills.length);
  });

  it.each(golden.bills.map((bill) => [`${bill.id}: ${bill.description}`, bill] as const))("%s", (_name, bill) => {
    const actions = actionsFromCongressGov(apiActions(bill));
    const status = deriveBillStatus({
      billType: bill.billType,
      number: bill.number,
      title: bill.title,
      laws: bill.laws,
      rollCallResults: bill.rollCallResults,
      actions,
    });
    expect(status.stage).toBe(bill.expect.stage);
    expect(status.date).toBe(bill.expect.date);
    expect(status.unmapped).toEqual(bill.expect.unmapped ?? []);
    if (bill.expect.detail) expect(status.detail).toBe(bill.expect.detail);
    expect(status.actionIndex).not.toBeNull();
    const setBy = actions[status.actionIndex!]!;
    expect(setBy.date).toBe(status.date);
    if (bill.expect.setBy) expect(setBy.text).toBe(bill.expect.setBy);
    if (bill.expect.setBySourceSystem !== undefined) expect(setBy.sourceSystem?.code).toBe(bill.expect.setBySourceSystem);
  });

  it("covers every stage the site shows", () => {
    const stages = new Set(golden.bills.map((b) => b.expect.stage));
    for (const stage of ["introduced", "referred", "reported", "passed_one_chamber", "passed_both", "presented", "became_law", "vetoed", "veto_overridden", "failed", "agreed_to", "sent_to_states"] as const) {
      expect(stages, stage).toContain(stage);
    }
  });
});

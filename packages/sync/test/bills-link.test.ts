/**
 * Linking votes to bills from the TypeScript side: what reconcile_vote_bills() changed becomes
 * cache tags and the run summary. The function itself is tested in supabase/tests/bills.sql.
 */
import { describe, expect, it } from "vitest";
import { linkVotesToBills } from "../src/bills/link.js";
import { MAX_BILL_TAGS, addBillTags } from "../src/bills/ingest.js";
import { FakeBillsDb, FakeCongressGov, billContext } from "./fake-bills.js";

describe("linkVotesToBills", () => {
  it("tags each changed vote and both its new and previous bill, and summarizes", async () => {
    const db = new FakeBillsDb();
    db.reconcile = [
      { vote_id: "h-119-1-45", bill_id: "119-hr-101", previous_bill_id: null },
      { vote_id: "s-119-1-88", bill_id: "119-hr-101", previous_bill_id: "119-s-5" },
      { vote_id: "h-119-1-9", bill_id: null, previous_bill_id: "119-hres-3" },
    ];
    db.linkCounts = { disagree: 2, disagree_ids: ["h-119-1-12", "s-119-1-3"], unstored_bills: 7 };
    db.missingVotes = ["h-119-1-999"];
    const ctx = billContext(db, new FakeCongressGov());
    const summary = await linkVotesToBills(ctx);

    expect(summary).toEqual({ changed: 3, disagree: 2, disagreeIds: ["h-119-1-12", "s-119-1-3"], missingVotes: 1, missingVoteIds: ["h-119-1-999"], unstoredBills: 7 });
    expect(ctx.summary.vote_bill_links).toEqual(summary);
    expect([...ctx.changedTags].sort()).toEqual([
      "bill:119-hr-101",
      "bill:119-hres-3",
      "bill:119-s-5",
      "bills",
      "vote:h-119-1-45",
      "vote:h-119-1-9",
      "vote:s-119-1-88",
      "votes",
    ]);
  });

  it("changes no tags when nothing moved", async () => {
    const ctx = billContext(new FakeBillsDb(), new FakeCongressGov());
    const summary = await linkVotesToBills(ctx);
    expect(summary).toMatchObject({ changed: 0, disagree: 0, disagreeIds: [], missingVotes: 0 });
    expect(ctx.changedTags.size).toBe(0);
  });
});

describe("addBillTags", () => {
  it("sends bill:{id} for the first MAX_BILL_TAGS bills of a run, then only bills", () => {
    const ctx = billContext(new FakeBillsDb(), new FakeCongressGov());
    for (let n = 0; n < MAX_BILL_TAGS + 10; n++) addBillTags(ctx, `119-hr-${n}`, `119-hr-${n}`);
    expect(ctx.changedTags.size).toBe(MAX_BILL_TAGS + 1);
    expect(ctx.changedTags.has("bills")).toBe(true);
    expect(ctx.changedTags.has(`bill:119-hr-${MAX_BILL_TAGS}`)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { BudgetExhaustedError, RunStoppedError } from "../src/budget.js";
import { runOutcome } from "../src/outcome.js";

const facts = { budgetRemaining: 10, fetchFailures: [] as string[] };

describe("runOutcome", () => {
  it("is succeeded when the job finished with budget left and nothing skipped", () => {
    expect(runOutcome(facts)).toEqual({ status: "succeeded" });
  });

  it("turns each clean early stop into partial with its stop_reason", () => {
    for (const reason of ["time_limit", "size_limit"] as const) {
      expect(runOutcome({ ...facts, thrown: new RunStoppedError(reason, `stopped: ${reason}`) })).toEqual({
        status: "partial",
        stopReason: reason,
        error: `stopped: ${reason}`,
      });
    }
    expect(runOutcome({ ...facts, thrown: new BudgetExhaustedError(700) })).toMatchObject({ status: "partial", stopReason: "request_budget" });
    expect(runOutcome({ ...facts, thrown: new BudgetExhaustedError(700, "hourly_quota", "spent") })).toMatchObject({
      status: "partial",
      stopReason: "hourly_quota",
    });
  });

  it("is failed, with no stop_reason, for any other error", () => {
    expect(runOutcome({ ...facts, thrown: new Error("connection reset") })).toEqual({ status: "failed", error: "connection reset" });
    expect(runOutcome({ ...facts, thrown: "boom" })).toEqual({ status: "failed", error: "boom" });
  });

  it("is partial with request_budget when the job used its whole ceiling", () => {
    expect(runOutcome({ ...facts, budgetRemaining: 0 })).toEqual({ status: "partial", stopReason: "request_budget" });
  });

  it("is partial with no stop_reason when it only skipped failing files, so it isn't resumed", () => {
    expect(runOutcome({ ...facts, fetchFailures: ["a.xml", "b.xml"] })).toEqual({
      status: "partial",
      error: "skipped after repeated errors: a.xml, b.xml",
    });
  });
});

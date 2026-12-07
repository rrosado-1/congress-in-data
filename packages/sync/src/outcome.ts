/**
 * How a finished job maps to its sync_runs row. backfill_pending() reads status and stop_reason,
 * so this mapping decides whether the hourly schedule resumes a backfill.
 */
import { RunStoppedError, type StopReason } from "./budget.js";
import type { RunStatus } from "./sync-runs.js";

export interface RunOutcome {
  status: RunStatus;
  stopReason?: StopReason;
  error?: string;
}

export interface RunFacts {
  /** What the job threw, if it threw. */
  thrown?: unknown;
  /** Congress.gov requests left under the run's ceiling. */
  budgetRemaining: number;
  /** Source files skipped after repeated errors. */
  fetchFailures: string[];
}

export function runOutcome({ thrown, budgetRemaining, fetchFailures }: RunFacts): RunOutcome {
  if (thrown !== undefined) {
    const error = thrown instanceof Error ? thrown.message : String(thrown);
    // A clean early stop (budget, hourly quota, time, size, or a backfill Congress.gov stopped
    // answering) is resumable; anything else failed.
    if (thrown instanceof RunStoppedError) return { status: "partial", stopReason: thrown.reason, error };
    return { status: "failed", error };
  }
  const spent = budgetRemaining === 0;
  const outcome: RunOutcome = { status: spent || fetchFailures.length > 0 ? "partial" : "succeeded" };
  if (spent) outcome.stopReason = "request_budget";
  if (fetchFailures.length > 0) outcome.error = `skipped after repeated errors: ${fetchFailures.slice(0, 20).join(", ")}`;
  return outcome;
}

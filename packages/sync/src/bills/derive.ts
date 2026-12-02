/**
 * Derived bill status, stored (plan: PR 6). deriveBillStatus (status.ts) works on one bill's
 * actions; this module feeds it stored rows and the stored roll calls they cite. What lands in bills:
 *
 *  - status_stage, status_date, status_detail: the stage (BILL_STAGES), the date of the action
 *    that set it, and bill_info's finer code (PASS_OVER:HOUSE, ENACTED:SIGNED ...).
 *  - status_seq: bill_actions.seq of that action, so the feed can cite it.
 *  - status_unmapped: texts of actions no pattern could place (null when none), so a data check
 *    can count them and the patterns can be extended. They leave the stage where it was.
 *
 * storeBill (store.ts) writes the status in the same transaction as the actions;
 * recomputeBillStatuses (status-run.ts) redoes every stored bill from its stored rows.
 */
import type { Queryable } from "../db.js";
import { statusActionsFromRows, type BillActionRow, type BillType } from "./parse.js";
import { deriveBillStatus, type BillAction, type BillStatus } from "./status.js";

/** The bill fields the status reads. */
export interface StatusBill {
  id: string;
  billType: BillType;
  number: number;
  title: string | null;
  laws: readonly string[];
}

export type StatusRow = Pick<BillActionRow, "seq" | "action_date" | "text" | "action_code" | "source_system" | "vote_ids" | "committee_codes">;

/** deriveBillStatus's input from stored rows, seq order: PR 5's statusActionsFromRows plus the committees each names. */
export function actionsFromRows(rows: readonly StatusRow[]): BillAction[] {
  const sorted = [...rows].sort((a, b) => a.seq - b.seq);
  return statusActionsFromRows(sorted).map((action, i) => {
    const committees = sorted[i]!.committee_codes;
    return committees && committees.length > 0 ? { ...action, committees: [...committees] } : action;
  });
}

export interface StoredStatus extends BillStatus {
  /** bill_actions.seq of the action that set the stage; null for a bill with no actions. */
  seq: number | null;
}

/** Unmapped texts kept per bill; the rest are counted in the run summary only. */
export const MAX_UNMAPPED_STORED = 20;
/** Characters kept of each unmapped text. */
export const MAX_UNMAPPED_LENGTH = 500;

/**
 * Whether a stored roll call's result (votes.result, free text from the House Clerk and
 * senate.gov) says the question passed: true, false, or null when it doesn't say (a Speaker
 * election's "Johnson (LA)", "Guilty", a point of order "Well Taken").
 */
export function votePassed(result: string | null | undefined): boolean | null {
  const r = result?.trim().toLowerCase() ?? "";
  if (r === "") return null;
  if (/\bveto (?:not sustained|overridden)\b/.test(r)) return true;
  if (/\b(?:fail(?:ed)?|defeated|rejected|not agreed|not invoked|not passed|not adopted|not confirmed|veto sustained)\b/.test(r)) return false;
  if (/\b(?:passed|agreed to|adopted|confirmed|invoked|concurred)\b/.test(r)) return true;
  return null;
}

/** Stored roll call results for these vote IDs, where the result says. */
export async function rollCallResults(sql: Queryable, voteIds: readonly string[]): Promise<Map<string, boolean>> {
  const ids = [...new Set(voteIds)];
  const results = new Map<string, boolean>();
  if (ids.length === 0) return results;
  const rows = await sql<{ id: string; result: string | null }[]>`select id, result from votes where id = any(${ids}::text[])`;
  for (const row of rows) {
    const passed = votePassed(row.result);
    if (passed !== null) results.set(row.id, passed);
  }
  return results;
}

/** A bill's status from its stored action rows (any order; seq decides). */
export function statusFromRows(bill: StatusBill, rows: readonly StatusRow[], results: ReadonlyMap<string, boolean> = new Map()): StoredStatus {
  const sorted = [...rows].sort((a, b) => a.seq - b.seq);
  const status = deriveBillStatus({
    billType: bill.billType,
    number: bill.number,
    title: bill.title ?? undefined,
    laws: bill.laws,
    actions: actionsFromRows(sorted),
    rollCallResults: results as Map<string, boolean>,
  });
  return { ...status, seq: status.actionIndex === null ? null : (sorted[status.actionIndex]?.seq ?? null) };
}

/** What bills.status_unmapped holds for these texts: at most MAX_UNMAPPED_STORED, each cut to MAX_UNMAPPED_LENGTH; null when none. */
export function storedUnmapped(unmapped: readonly string[]): string[] | null {
  if (unmapped.length === 0) return null;
  return unmapped.slice(0, MAX_UNMAPPED_STORED).map((t) => t.slice(0, MAX_UNMAPPED_LENGTH));
}

// ---------------------------------------------------------------------------
// Unmapped actions, counted for the run summary.
// ---------------------------------------------------------------------------

export interface UnmappedTally {
  /** Bills with at least one unmapped action. */
  bills: number;
  actions: number;
  /** The most frequent unmapped texts (numbers and Record citations folded), with bill counts. */
  top: { text: string; bills: number }[];
}

/** Folds an action text so the same wording about different bills or votes counts once. */
export function unmappedPattern(text: string): string {
  return text
    .replace(/\s*\((?:text|consideration|CR)\b[^()]*\)\.?\s*$/i, "")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

export class UnmappedCounter {
  private bills = 0;
  private actions = 0;
  private readonly patterns = new Map<string, number>();

  add(unmapped: readonly string[]): void {
    if (unmapped.length === 0) return;
    this.bills += 1;
    this.actions += unmapped.length;
    for (const pattern of new Set(unmapped.map(unmappedPattern))) this.patterns.set(pattern, (this.patterns.get(pattern) ?? 0) + 1);
  }

  tally(top = 10): UnmappedTally {
    return {
      bills: this.bills,
      actions: this.actions,
      top: [...this.patterns]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, top)
        .map(([text, bills]) => ({ text, bills })),
    };
  }
}

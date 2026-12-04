/**
 * Reads for the home page's activity feed. The feed is a materialized view the sync refreshes after
 * each run that changes votes or bills; it's cached under the `feed` tag, which the sync revalidates
 * after each refresh.
 */
import type { PostgrestError } from "@supabase/supabase-js";
import type { FeedChamber, FeedRow, FeedWindow } from "./feed-view";
import { getSupabase, SYNC_STATUS_TAG } from "./supabase";

export const FEED_TAG = "feed";

/** Rows read for one page (a busy week has about 150). */
export const FEED_PAGE_LIMIT = 1000;

const COLUMNS =
  "id, kind, occurred_on, occurred_at, congress, chamber, vote_id, bill_id, stage, headline, title, bill_name, question, result, roll_number, yea, nay, nomination, election, bill_count";

/**
 * Errors meaning the feed isn't there yet rather than broken: the view doesn't exist (the
 * migration isn't applied, or PostgREST hasn't reloaded its schema), has never been filled, or
 * lacks a column the site reads (the site deployed a moment before the migration that adds it).
 */
function notReady(error: PostgrestError | null): boolean {
  if (!error) return false;
  return ["42P01", "PGRST205", "55000", "42703"].includes(error.code) || /has not been populated/i.test(error.message);
}

export type FeedPage =
  | {
      state: "ok";
      rows: FeedRow[];
      /** True when the page hit FEED_PAGE_LIMIT and some rows were left out. */
      cut: boolean;
      /** The newest day with anything before the page's first day, for the Older link; null when there's none. */
      olderUntil: string | null;
    }
  | { state: "not_ready" };

function inChamber<Q extends { or: (filter: string) => Q }>(query: Q, chamber: FeedChamber): Q {
  // A bill step that isn't one chamber's (passed both, signed, vetoed) shows under either.
  return chamber === "all" ? query : query.or(`chamber.eq.${chamber},chamber.is.null`);
}

export async function listFeed(w: Pick<FeedWindow, "from" | "until" | "chamber">): Promise<FeedPage | null> {
  const db = getSupabase([FEED_TAG]);
  if (!db) return null;
  const page = inChamber(
    db.from("activity_feed").select(COLUMNS).gte("occurred_on", w.from).lte("occurred_on", w.until),
    w.chamber,
  )
    .order("occurred_on", { ascending: false })
    .order("occurred_at", { ascending: false, nullsFirst: false })
    .order("id", { ascending: true })
    .limit(FEED_PAGE_LIMIT);
  const older = inChamber(db.from("activity_feed").select("occurred_on").lt("occurred_on", w.from), w.chamber)
    .order("occurred_on", { ascending: false })
    .limit(1);
  const [rows, before] = await Promise.all([page, older]);
  if (notReady(rows.error) || notReady(before.error)) return { state: "not_ready" };
  if (rows.error) throw new Error(`activity feed: ${rows.error.message}`);
  if (before.error) throw new Error(`activity feed (older days): ${before.error.message}`);
  const data = (rows.data ?? []) as unknown as FeedRow[];
  return {
    state: "ok",
    rows: data,
    cut: data.length >= FEED_PAGE_LIMIT,
    olderUntil: (before.data?.[0] as { occurred_on: string } | undefined)?.occurred_on ?? null,
  };
}

export interface BillLoad {
  /** Bills stored for the Congress. */
  stored: number;
  /** A pass of the bill load has started for the Congress and none has read every bill type yet. */
  unfinished: boolean;
}

/**
 * Whether the bill load is done, for the notes on the feed and committee pages: until the backfill
 * has read every bill type once, bill steps, daily counts and committee counts are partial.
 *
 * bill_load_finished() reads the run cursor, which visitors can't: unfinished while a pass of the
 * Congress has started and none has finished. The latest run's status isn't enough: a pass that ends
 * with a few bills it couldn't read ends 'partial' and nothing resumes it. If the call fails (say, a
 * deploy ahead of its migration) the note shows, the safe side.
 */
export async function billLoad(congress: number): Promise<BillLoad | null> {
  const db = getSupabase(["bills", SYNC_STATUS_TAG]);
  if (!db) return null;
  const [bills, finished] = await Promise.all([
    db.from("bills").select("id", { count: "exact", head: true }).eq("congress", congress),
    db.rpc("bill_load_finished", { p_congress: congress }, { get: true }),
  ]);
  return { stored: bills.error ? 0 : (bills.count ?? 0), unfinished: finished.error ? true : finished.data !== true };
}

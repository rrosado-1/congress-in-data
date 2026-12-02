/**
 * The home page's activity feed (supabase/migrations/20261208000000_activity_feed.sql): a
 * materialized view of roll calls, bills reaching a stage and daily counts of new bills, which the
 * sync refreshes after any run that changed votes or bills, then revalidates the site's `feed` tag.
 *
 * A failed refresh never fails the run: the view keeps its last rows, the error is logged and
 * recorded in sync_runs.summary.activity_feed ({ refreshed: false, error }), and the next run that
 * changes anything, or the next nightly run, refreshes it again.
 */
import type { Queryable } from "./db.js";
import { log } from "./log.js";
import type { BillStage } from "./bills/status.js";

/** The site's cache tag for the feed. */
export const FEED_TAG = "feed";

/**
 * The stages that put a bill in the feed: a committee report and every stage after it, ending or
 * not. Introduced (the daily count covers new bills) and Referred to committee don't. Cosponsor
 * changes and procedural actions never set a stage, so they never make a row either. The view's
 * activity_feed_counts_stage() holds the same list; test/feed-sql.test.ts checks they agree.
 */
export const FEED_STAGES: readonly BillStage[] = [
  "reported",
  "passed_one_chamber",
  "passed_both",
  "presented",
  "became_law",
  "vetoed",
  "veto_overridden",
  "failed",
  "agreed_to",
  "sent_to_states",
];

/** Whether a bill at this stage has a row in the feed. */
export function isFeedStage(stage: string | null | undefined): boolean {
  return (FEED_STAGES as readonly string[]).includes(stage ?? "");
}

/** Whether a run's cache tags say stored votes or bills changed, so the feed may have too. */
export function feedAffected(tags: Iterable<string>): boolean {
  for (const tag of tags) {
    if (tag === "votes" || tag === "bills" || tag.startsWith("vote:") || tag.startsWith("bill:")) return true;
  }
  return false;
}

export interface FeedRefresh {
  refreshed: boolean;
  /** False for the first refresh of a view that has never been filled, which can't be concurrent. */
  concurrently?: boolean;
  rows?: number;
  ms: number;
  error?: string;
}

/** Refreshes the view through refresh_activity_feed(). Throws on failure. */
export async function refreshActivityFeed(sql: Queryable): Promise<{ concurrently: boolean; rows: number }> {
  const [row] = await sql<{ refreshed_concurrently: boolean; feed_rows: string | number }[]>`
    select refreshed_concurrently, feed_rows from refresh_activity_feed()`;
  if (!row) throw new Error("refresh_activity_feed returned no row");
  return { concurrently: row.refreshed_concurrently, rows: Number(row.feed_rows) };
}

export interface FeedRunOptions {
  /** The run's cache tags so far; the feed is refreshed only if they show votes or bills changed. */
  changedTags: Iterable<string>;
  /** Refresh even when nothing changed (the nightly run, so a failed refresh is retried within a day). */
  force?: boolean;
  /** Where the outcome is recorded: sync_runs.summary.activity_feed. */
  summary?: Record<string, unknown>;
  now?: () => number;
}

/**
 * The end-of-run refresh. Returns the cache tags to send ([FEED_TAG] after a refresh, [] when
 * skipped or failed). Never throws.
 */
export async function refreshFeedForRun(sql: Queryable, options: FeedRunOptions): Promise<string[]> {
  if (!options.force && !feedAffected(options.changedTags)) return [];
  const now = options.now ?? Date.now;
  const started = now();
  let outcome: FeedRefresh;
  try {
    const { concurrently, rows } = await refreshActivityFeed(sql);
    outcome = { refreshed: true, concurrently, rows, ms: now() - started };
    log("info", "activity feed refreshed", { ...outcome });
  } catch (error) {
    outcome = { refreshed: false, ms: now() - started, error: error instanceof Error ? error.message : String(error) };
    log("error", "activity feed refresh failed; the site keeps the previous feed", { ...outcome });
  }
  if (options.summary) options.summary.activity_feed = outcome;
  return outcome.refreshed ? [FEED_TAG] : [];
}

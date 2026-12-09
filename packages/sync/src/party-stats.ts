/**
 * Party statistics (supabase/migrations/20261209000000_party_stats.sql): materialized views of each
 * roll call's party sides, members' unity scores, votes against the party and missed votes, and
 * (20261219050000_member_similarity.sql) who each member votes with most and least, which
 * the sync refreshes after any run that changed votes, then revalidates the site's `party-stats` tag.
 *
 * Like the activity feed (feed.ts), a failed refresh never fails the run: the views keep their last
 * rows, the error is logged and recorded in sync_runs.summary.party_stats ({ refreshed: false,
 * error }), and the next run that changes votes, or the next nightly run, refreshes them again.
 */
import type { Queryable } from "./db.js";
import { log } from "./log.js";

/** The site's cache tag for pages that read the party statistics views. */
export const PARTY_STATS_TAG = "party-stats";

/** The materialized views refresh_party_stats() refreshes, in its order. */
export const PARTY_STATS_VIEWS = ["vote_party_sides", "member_unity", "party_defections", "member_missed_votes", "member_similarity"] as const;

/**
 * Whether a run's cache tags say stored votes changed. Bills don't feed the statistics. Members
 * barely do: a member's party for a vote is stored on the vote's own rows, and only whether they
 * hold a delegate seat comes from terms, which the nightly run (always refreshed) keeps current.
 */
export function partyStatsAffected(tags: Iterable<string>): boolean {
  for (const tag of tags) {
    if (tag === "votes" || tag.startsWith("vote:")) return true;
  }
  return false;
}

export interface PartyStatsView {
  view: string;
  /** False for the first refresh of a view that has never been filled, which can't be concurrent. */
  concurrently: boolean;
  rows: number;
}

export interface PartyStatsRefresh {
  refreshed: boolean;
  views?: PartyStatsView[];
  ms: number;
  error?: string;
}

/** Refreshes the views through refresh_party_stats(), in one transaction. Throws on failure. */
export async function refreshPartyStats(sql: Queryable): Promise<PartyStatsView[]> {
  const rows = await sql<{ view_name: string; refreshed_concurrently: boolean; view_rows: string | number }[]>`
    select view_name, refreshed_concurrently, view_rows from refresh_party_stats()`;
  if (rows.length === 0) throw new Error("refresh_party_stats returned no rows");
  return rows.map((r) => ({ view: r.view_name, concurrently: r.refreshed_concurrently, rows: Number(r.view_rows) }));
}

export interface PartyStatsRunOptions {
  /** The run's cache tags so far; the views are refreshed only if they show votes changed. */
  changedTags: Iterable<string>;
  /** Refresh even when nothing changed (the nightly run, so a failed refresh is retried within a day). */
  force?: boolean;
  /** Where the outcome is recorded: sync_runs.summary.party_stats. */
  summary?: Record<string, unknown>;
  now?: () => number;
}

/**
 * The end-of-run refresh. Returns the cache tags to send ([PARTY_STATS_TAG] after a refresh, []
 * when skipped or failed). Never throws.
 */
export async function refreshPartyStatsForRun(sql: Queryable, options: PartyStatsRunOptions): Promise<string[]> {
  if (!options.force && !partyStatsAffected(options.changedTags)) return [];
  const now = options.now ?? Date.now;
  const started = now();
  let outcome: PartyStatsRefresh;
  try {
    const views = await refreshPartyStats(sql);
    outcome = { refreshed: true, views, ms: now() - started };
    log("info", "party statistics refreshed", { ...outcome });
  } catch (error) {
    outcome = { refreshed: false, ms: now() - started, error: error instanceof Error ? error.message : String(error) };
    log("error", "party statistics refresh failed; the site keeps the previous figures", { ...outcome });
  }
  if (options.summary) options.summary.party_stats = outcome;
  return outcome.refreshed ? [PARTY_STATS_TAG] : [];
}

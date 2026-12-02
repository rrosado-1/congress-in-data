/**
 * Maintenance, run by hand (Actions > "Sync maintenance"), once after Phase 2's PR 3 merges and
 * again whenever dead space builds up. Uses no Congress.gov requests.
 *
 *  - VACUUM FULL raw_payloads: the table is rewritten often, and its dead rows count toward the
 *    free plan's 500 MB (15 MB on disk for 1.2 MB of content on Dec 2, 2026).
 *  - REINDEX TABLE member_votes: its indexes bloated during the vote backfill.
 *  - Marks runs still 'running' 7 hours after they started (killed jobs) as failed.
 *
 * VACUUM and REINDEX can't run inside a transaction, so they go over a reserved connection as
 * plain statements. Both lock their table briefly: the site's reads are cached, and the sync
 * waits for the lock rather than failing.
 */
import type { Sql } from "../db.js";
import { databaseSizeBytes, formatMb } from "../guard.js";
import { log } from "../log.js";
import { failStaleRuns } from "../sync-runs.js";

export const MAINTENANCE_STATEMENTS = ["vacuum full raw_payloads", "reindex table member_votes"] as const;

interface Sizes {
  database: number;
  raw_payloads: number;
  member_votes: number;
}

async function sizes(sql: Sql): Promise<Sizes> {
  const [row] = await sql<{ database: string; raw_payloads: string; member_votes: string }[]>`
    select database_size_bytes()::text as database,
           pg_total_relation_size('public.raw_payloads')::text as raw_payloads,
           pg_total_relation_size('public.member_votes')::text as member_votes`;
  return { database: Number(row!.database), raw_payloads: Number(row!.raw_payloads), member_votes: Number(row!.member_votes) };
}

const readable = (s: Sizes) => ({ database: formatMb(s.database), raw_payloads: formatMb(s.raw_payloads), member_votes: formatMb(s.member_votes) });

export async function runMaintenance(sql: Sql): Promise<{ before: Sizes; after: Sizes; abandoned: number[] }> {
  const abandoned = await failStaleRuns(sql);
  log(abandoned.length > 0 ? "warn" : "info", "stale sync runs marked failed", { ids: abandoned });

  const before = await sizes(sql);
  log("info", "maintenance: sizes before", { bytes: before, ...readable(before) });

  const conn = await sql.reserve();
  try {
    // Supabase may set a statement timeout for the role; these can take a while on a big table.
    await conn.unsafe("set statement_timeout = 0");
    for (const statement of MAINTENANCE_STATEMENTS) {
      const started = Date.now();
      await conn.unsafe(statement);
      log("info", `maintenance: ${statement}`, { seconds: Math.round((Date.now() - started) / 100) / 10 });
    }
  } finally {
    await conn.unsafe("reset statement_timeout").catch(() => {});
    conn.release();
  }

  const after = await sizes(sql);
  log("info", "maintenance: sizes after", {
    bytes: after,
    ...readable(after),
    reclaimed: formatMb(before.database - after.database),
  });
  return { before, after, abandoned };
}

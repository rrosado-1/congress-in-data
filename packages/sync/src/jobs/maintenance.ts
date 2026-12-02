/**
 * Maintenance, run by hand (Actions > "Sync maintenance"), once after Phase 2's PR 3 merges and
 * again whenever dead space builds up. Uses no Congress.gov requests.
 *
 *  - VACUUM FULL raw_payloads: the table is rewritten often, and its dead rows count toward the
 *    free plan's 500 MB (15 MB on disk for 1.2 MB of content on Dec 2, 2026). It locks the table
 *    while it runs; visitors can't read raw_payloads, and a sync waits for it.
 *  - REINDEX TABLE CONCURRENTLY member_votes: its indexes bloated during the vote backfill.
 *    Concurrently, so the site's reads of member_votes (vote and member pages) aren't blocked.
 *    If it fails part way it leaves invalid "_ccnew" indexes behind; those are dropped.
 *  - Marks runs still 'running' 7 hours after they started (killed jobs) as failed.
 *
 * VACUUM and REINDEX CONCURRENTLY can't run inside a transaction, so they go over a reserved
 * connection as plain statements, with a lock timeout so neither waits in a lock queue forever.
 */
import type { ReservedSql, Sql } from "../db.js";
import { databaseSizeBytes, formatMb } from "../guard.js";
import { log } from "../log.js";
import { failStaleRuns } from "../sync-runs.js";

export const MAINTENANCE_STATEMENTS = ["vacuum full raw_payloads", "reindex table concurrently member_votes"] as const;
export const LOCK_TIMEOUT = "30s";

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

/** Invalid indexes a failed REINDEX CONCURRENTLY left on member_votes (named like member_votes_pkey_ccnew). */
export async function dropLeftoverReindexes(conn: ReservedSql): Promise<string[]> {
  const rows = await conn<{ name: string }[]>`
    select c.relname as name
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    where i.indrelid = 'public.member_votes'::regclass
      and not i.indisvalid
      and c.relname ~ '_ccnew[0-9]*$'`;
  for (const { name } of rows) await conn.unsafe(`drop index concurrently if exists public.${quoteIdent(name)}`);
  return rows.map((r) => r.name);
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export async function runMaintenance(sql: Sql): Promise<{ before: Sizes; after: Sizes; abandoned: number[] }> {
  const abandoned = await failStaleRuns(sql);
  log(abandoned.length > 0 ? "warn" : "info", "stale sync runs marked failed", { ids: abandoned });

  const before = await sizes(sql);
  log("info", "maintenance: sizes before", { bytes: before, ...readable(before) });

  const conn = await sql.reserve();
  try {
    // Supabase may set a statement timeout for the role; these can take a while on a big table.
    await conn.unsafe("set statement_timeout = 0");
    await conn.unsafe(`set lock_timeout = '${LOCK_TIMEOUT}'`);
    for (const statement of MAINTENANCE_STATEMENTS) {
      const started = Date.now();
      try {
        await conn.unsafe(statement);
      } catch (error) {
        if (statement.startsWith("reindex")) {
          const dropped = await dropLeftoverReindexes(conn).catch(() => [] as string[]);
          log("error", `maintenance: ${statement} failed`, { error: error instanceof Error ? error.message : String(error), droppedLeftoverIndexes: dropped });
        }
        throw error;
      }
      log("info", `maintenance: ${statement}`, { seconds: Math.round((Date.now() - started) / 100) / 10 });
    }
  } finally {
    await conn.unsafe("reset lock_timeout").catch(() => {});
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

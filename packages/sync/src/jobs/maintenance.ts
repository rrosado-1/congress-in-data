/**
 * Maintenance, run by hand (Actions > "Sync maintenance"), once after Phase 2's PR 3 merges and
 * again whenever dead space builds up. Uses no Congress.gov requests.
 *
 *  - VACUUM FULL raw_payloads: the table is rewritten often, and its dead rows count toward the
 *    free plan's 500 MB (15 MB on disk for 1.2 MB of content on Dec 2, 2026). It locks the table
 *    while it runs; visitors can't read raw_payloads, and a sync waits for it.
 *  - VACUUM FULL committee_members: rewrites the table so the fillfactor its migration sets
 *    (70, room for the nightly last_seen updates to be HOT) applies to the existing pages too. The
 *    table is small (about 4,000 rows a Congress); the committee pages wait for it, briefly.
 *  - REINDEX INDEX CONCURRENTLY on member_votes' two indexes (member_votes_pkey and
 *    member_votes_member_idx): they bloated during the vote backfill. Concurrently, so the site's
 *    reads of member_votes (vote and member pages) aren't blocked. Each index is named rather than
 *    rebuilding the whole table: REINDEX TABLE also rebuilds the TOAST table's index, and a failure
 *    part way there leaves an invalid pg_toast "_ccnew" index that can't be dropped without
 *    superuser rights. If a rebuild here fails part way, its invalid "_ccnew" index on member_votes
 *    is dropped.
 *  - Marks runs still 'running' 7 hours after they started (killed jobs) as failed.
 *
 * VACUUM and REINDEX CONCURRENTLY can't run inside a transaction, so they go over a reserved
 * connection as plain statements, with a lock timeout so neither waits in a lock queue forever.
 */
import type { ReservedSql, Sql } from "../db.js";
import { databaseSizeBytes, formatMb } from "../guard.js";
import { log } from "../log.js";
import { failStaleRuns } from "../sync-runs.js";

/** member_votes' indexes, as named by the init migration (the primary key's default name). */
export const MEMBER_VOTES_INDEXES = ["member_votes_pkey", "member_votes_member_idx"] as const;

export const MAINTENANCE_STATEMENTS = [
  "vacuum full raw_payloads",
  "vacuum full committee_members",
  ...MEMBER_VOTES_INDEXES.map((name) => `reindex index concurrently public.${name}`),
] as const;
export const LOCK_TIMEOUT = "30s";

/** Postgres's lock_not_available: lock_timeout ran out. */
const LOCK_NOT_AVAILABLE = "55P03";

/** What to log when a statement fails; a lock timeout gets a hint about where to look. */
export function describeMaintenanceError(statement: string, error: unknown): { message: string; hint?: string } {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  if (code === LOCK_NOT_AVAILABLE || /lock timeout/i.test(message)) {
    return {
      message,
      hint:
        `"${statement}" waited ${LOCK_TIMEOUT} for a lock and gave up. A long-running transaction elsewhere ` +
        "(an open SQL editor session, a stuck query, or a sync still writing) may be holding it; " +
        "check pg_stat_activity for old 'idle in transaction' or active sessions, then run maintenance again.",
    };
  }
  return { message };
}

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
        const { message, hint } = describeMaintenanceError(statement, error);
        const dropped = statement.startsWith("reindex") ? await dropLeftoverReindexes(conn).catch(() => [] as string[]) : [];
        log("error", `maintenance: ${statement} failed`, { error: message, ...(hint ? { hint } : {}), ...(dropped.length ? { droppedLeftoverIndexes: dropped } : {}) });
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

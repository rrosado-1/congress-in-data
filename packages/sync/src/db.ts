/**
 * Direct Postgres connection to Supabase for the sync job.
 * A direct connection (rather than the REST API) lets a vote and its member_votes
 * be replaced inside one transaction, so the site never shows half a vote.
 * Use the session pooler connection string: it works over IPv4 from GitHub-hosted runners.
 */
import postgres from "postgres";

export type Sql = postgres.Sql;
export type ReservedSql = postgres.ReservedSql;
/** A connection or an open transaction: anything that runs a query. */
export type Queryable = Sql | postgres.TransactionSql;

export function connect(databaseUrl: string): Sql {
  return postgres(databaseUrl, {
    max: 4,
    idle_timeout: 20,
    connect_timeout: 30,
    prepare: false, // safe with Supabase's poolers
    onnotice: () => {},
  });
}

/** Postgres error codes after which a transaction can simply be run again: deadlock, serialization failure. */
const RETRYABLE = new Set(["40P01", "40001"]);

export function isRetryableTransactionError(error: unknown): boolean {
  return typeof error === "object" && error !== null && RETRYABLE.has(String((error as { code?: unknown }).code));
}

/**
 * Runs a whole transaction again when Postgres aborts it as a deadlock victim (or a serialization
 * failure): the other side has gone on by then, so a second try normally goes through. Jobs with
 * different concurrency groups (the nightly's member load and the backfill's bill writes, which
 * both touch members) can overlap, and on Dec 4, 2026 they deadlocked once. fn must be safe to
 * run again from the start: a transaction (sql.begin) is, since the aborted one wrote nothing.
 */
export async function retryOnDeadlock<T>(
  fn: () => Promise<T>,
  options: { attempts?: number; sleep?: (ms: number) => Promise<void>; onRetry?: (attempt: number, error: unknown) => void } = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= attempts || !isRetryableTransactionError(error)) throw error;
      options.onRetry?.(attempt, error);
      // A little jitter, so the two sides don't meet again in the same step.
      await sleep(200 * attempt + Math.floor(Math.random() * 200));
    }
  }
}

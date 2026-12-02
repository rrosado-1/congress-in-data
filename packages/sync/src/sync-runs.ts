/**
 * sync_runs drives freshness stamps on the site and resumable backfills.
 */
import type postgres from "postgres";
import type { StopReason } from "./budget.js";
import type { Sql } from "./db.js";

export type JobName = "incremental" | "nightly" | "backfill";
export type RunStatus = "succeeded" | "partial" | "failed";

export interface SyncRun {
  id: number;
  job: JobName;
  startedAt: Date;
}

export async function startRun(sql: Sql, job: JobName, cursor: unknown = null): Promise<SyncRun> {
  const [row] = await sql<{ id: string; started_at: Date }[]>`
    insert into sync_runs (job, cursor) values (${job}, ${sql.json(cursor as postgres.JSONValue)})
    returning id, started_at`;
  return { id: Number(row!.id), job, startedAt: row!.started_at };
}

export async function finishRun(
  sql: Sql,
  run: SyncRun,
  outcome: { status: RunStatus; requestsUsed: number; cursor?: unknown; error?: string; stopReason?: StopReason; summary?: Record<string, unknown> },
): Promise<void> {
  const summary = outcome.summary && Object.keys(outcome.summary).length > 0 ? sql.json(outcome.summary as postgres.JSONValue) : null;
  await sql`
    update sync_runs set
      finished_at = now(),
      status = ${outcome.status},
      requests_used = ${outcome.requestsUsed},
      cursor = coalesce(${outcome.cursor === undefined ? null : sql.json(outcome.cursor as postgres.JSONValue)}, cursor),
      error = ${outcome.error ?? null},
      stop_reason = ${outcome.stopReason ?? null},
      summary = ${summary}
    where id = ${run.id}`;
}

/** Saves a running job's cursor as it goes, so a run that's killed or stops early resumes from it. */
export async function saveRunCursor(sql: Sql, run: SyncRun, cursor: unknown): Promise<void> {
  await sql`update sync_runs set cursor = ${sql.json(cursor as postgres.JSONValue)} where id = ${run.id}`;
}

/** The newest cursor a job saved, whatever became of its run. */
export async function latestCursor(sql: Sql, job: JobName): Promise<unknown> {
  const [row] = await sql<{ cursor: unknown }[]>`
    select cursor from sync_runs
    where job = ${job} and cursor is not null
    order by started_at desc limit 1`;
  return row?.cursor ?? null;
}

/** When the last successful run of a job started; incremental syncs look back from here. */
export async function lastSuccess(sql: Sql, job: JobName): Promise<{ startedAt: Date; cursor: unknown } | null> {
  const [row] = await sql<{ started_at: Date; cursor: unknown }[]>`
    select started_at, cursor from sync_runs
    where job = ${job} and status = 'succeeded'
    order by started_at desc limit 1`;
  return row ? { startedAt: row.started_at, cursor: row.cursor } : null;
}

/** The newest backfill cursor, finished or not, so a killed run resumes where it stopped. */
export async function latestBackfillCursor(sql: Sql): Promise<unknown> {
  const [row] = await sql<{ cursor: unknown }[]>`
    select cursor from sync_runs
    where job = 'backfill' and cursor is not null
    order by started_at desc limit 1`;
  return row?.cursor ?? null;
}

/** Marks runs left 'running' by a killed job (e.g. the 6-hour Actions limit) as failed. Returns their ids. */
export async function failStaleRuns(sql: Sql, olderThanHours = 7): Promise<number[]> {
  const rows = await sql<{ id: string }[]>`
    update sync_runs set status = 'failed', finished_at = now(),
      error = 'abandoned: still marked running ' || ${olderThanHours}::int || ' hours after it started; the job was killed or lost its connection'
    where status = 'running' and started_at < now() - make_interval(hours => ${olderThanHours})
    returning id`;
  return rows.map((r) => Number(r.id));
}


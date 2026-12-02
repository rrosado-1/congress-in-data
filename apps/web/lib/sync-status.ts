import type { SupabaseClient } from "@supabase/supabase-js";

/** The sync's jobs, in the order the status panel lists them (`JobName` in packages/sync). */
export const SYNC_JOBS = ["incremental", "nightly", "backfill"] as const;
export type SyncJob = (typeof SYNC_JOBS)[number];

/**
 * One sync run, with only the columns visitors may read (the site's grant on sync_runs names
 * them). Never the error, stop reason, cursor or summary: those can name internals.
 */
export type RunRow = { id: number; status: string; started_at: string; finished_at: string | null };
export type JobStatus = { job: SyncJob; latest: RunRow | null; lastSuccess: RunRow | null };

/** The columns read, and the only ones the health route returns. */
export const RUN_COLUMNS = "id,status,started_at,finished_at";

/** A run that left the data updated: finished, possibly stopped early by its budget (partial). */
export const SUCCESS_STATUSES = ["succeeded", "partial"] as const;

export const DEFAULT_STALE_AFTER_HOURS = 6;

/** STALE_AFTER_HOURS from the environment: a positive number of hours, else the default (6). */
export function staleAfterHours(raw: string | undefined = process.env.STALE_AFTER_HOURS): number {
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STALE_AFTER_HOURS;
}

/**
 * Whether data last updated at `at` is out of date at `nowMs`. No update on record is not
 * "stale" here: the freshness stamps already say "not synced yet", and the health route treats
 * it as a failure on its own.
 */
export function isStale(at: string | null, nowMs: number, hours: number): boolean {
  if (!at) return false;
  const t = Date.parse(at);
  if (Number.isNaN(t)) return false;
  return nowMs - t > hours * 3_600_000;
}

/** Each job's latest run (any status, running included) and latest successful run. Throws on a read error. */
export async function readSyncStatus(db: SupabaseClient): Promise<JobStatus[]> {
  return Promise.all(
    SYNC_JOBS.map(async (job): Promise<JobStatus> => {
      const [latest, lastSuccess] = await Promise.all([
        db.from("sync_runs").select(RUN_COLUMNS).eq("job", job).order("started_at", { ascending: false }).limit(1),
        db
          .from("sync_runs")
          .select(RUN_COLUMNS)
          .eq("job", job)
          .in("status", [...SUCCESS_STATUSES])
          .not("finished_at", "is", null)
          .order("finished_at", { ascending: false })
          .limit(1),
      ]);
      if (latest.error) throw new Error(`sync_runs ${job}: ${latest.error.message}`);
      if (lastSuccess.error) throw new Error(`sync_runs ${job}: ${lastSuccess.error.message}`);
      return { job, latest: pick(latest.data?.[0]), lastSuccess: pick(lastSuccess.data?.[0]) };
    }),
  );
}

/** Copies only the public columns, whatever the response carried. */
function pick(row: unknown): RunRow | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  return {
    id: Number(r.id),
    status: String(r.status),
    started_at: String(r.started_at),
    finished_at: typeof r.finished_at === "string" ? r.finished_at : null,
  };
}

/** The latest finished_at among the jobs' successful runs: when the data was last updated. */
export function lastUpdate(jobs: JobStatus[]): string | null {
  let best: string | null = null;
  for (const j of jobs) {
    const at = j.lastSuccess?.finished_at ?? null;
    if (at && (!best || Date.parse(at) > Date.parse(best))) best = at;
  }
  return best;
}

export type HealthReport = {
  ok: boolean;
  /** Set when ok is false. */
  reason?: "no_recent_incremental" | "not_configured" | "database_unavailable";
  checked_at: string;
  stale_after_hours: number;
  last_update: string | null;
  jobs: Partial<Record<SyncJob, { latest: RunRow | null; last_success: RunRow | null }>>;
};

/**
 * Healthy while the incremental job (new votes and bills every 30 minutes) has succeeded within
 * the threshold. A failed run that a later run recovered from isn't unhealthy; each job's latest
 * run is listed so it can be seen.
 */
export function healthReport(jobs: JobStatus[], nowMs: number, hours: number): HealthReport {
  const incremental = jobs.find((j) => j.job === "incremental")?.lastSuccess?.finished_at ?? null;
  const ok = incremental !== null && !isStale(incremental, nowMs, hours);
  return {
    ok,
    ...(ok ? {} : { reason: "no_recent_incremental" as const }),
    checked_at: new Date(nowMs).toISOString(),
    stale_after_hours: hours,
    last_update: lastUpdate(jobs),
    jobs: Object.fromEntries(jobs.map((j) => [j.job, { latest: j.latest, last_success: j.lastSuccess }])),
  };
}

/**
 * What the check behind the stale-data banner found: the current last-update time, fresh (no banner)
 * or stale (the banner, with that time); or no readable time (a shorter banner, with no time).
 */
export type BannerState = { kind: "fresh"; at: string } | { kind: "stale"; at: string } | { kind: "unconfirmed" };

/** While the banner shows, the shortest gap between checks of /api/health. */
export const RECHECK_MS = 60_000;
/**
 * How early a check may come and still count as due. The minute timer and Date.now() aren't in
 * step: browsers can fire an interval a few milliseconds early, and a check that found itself
 * at 59,996 ms would skip that tick and wait a whole extra minute. A second of slack covers that
 * without letting a burst of prompts (tab switches) check more than about once a minute.
 */
export const RECHECK_SLACK_MS = 1_000;

/**
 * Whether the banner should check /api/health again: never in a hidden tab, and at most about once
 * a RECHECK_MS whatever prompts it (the minute timer, the tab coming back into view).
 */
export function recheckDue(lastCheckMs: number | null, nowMs: number, hidden: boolean): boolean {
  if (hidden) return false;
  return lastCheckMs === null || nowMs - lastCheckMs >= RECHECK_MS - RECHECK_SLACK_MS;
}

/**
 * Reads the current last-update time from /api/health, bypassing every cache, and says whether it
 * is stale. The page's own time comes from a cached render, which can be old while the data isn't
 * (a rarely visited page keeps the time of its last render), so the banner asks this first.
 */
export async function confirmStale(fetchImpl: typeof fetch, nowMs: number, hours: number): Promise<BannerState> {
  let body: unknown;
  try {
    const response = await fetchImpl("/api/health", { cache: "no-store" });
    body = await response.json();
  } catch {
    return { kind: "unconfirmed" };
  }
  const at = body && typeof body === "object" ? (body as { last_update?: unknown }).last_update : null;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return { kind: "unconfirmed" };
  return isStale(at, nowMs, hours) ? { kind: "stale", at } : { kind: "fresh", at };
}

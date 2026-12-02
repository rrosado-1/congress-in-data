/**
 * Stops a long run cleanly before it hits a hard limit: the GitHub Actions job time limit
 * (6 hours) or the Supabase free plan's 500 MB database. The run ends as 'partial' with the
 * reason in sync_runs, and the hourly resume schedule picks it up (see backfill_pending()).
 */
import { RunStoppedError } from "./budget.js";
import type { Sql } from "./db.js";

/** The backfill stops at this size, leaving room under the free plan's 500 MB. */
export const DEFAULT_SIZE_LIMIT_MB = 430;
/** Runs stop on their own before the workflow's 350-minute timeout kills them. */
export const DEFAULT_TIME_LIMIT_MINUTES = 330;

const MB = 1024 * 1024;

export async function databaseSizeBytes(sql: Sql): Promise<number> {
  const [row] = await sql<{ bytes: string }[]>`select database_size_bytes()::text as bytes`;
  return Number(row?.bytes ?? 0);
}

export function formatMb(bytes: number): string {
  return `${(bytes / MB).toFixed(1)} MB`;
}

export interface RunGuardOptions {
  sizeBytes: () => Promise<number>;
  sizeLimitBytes: number;
  /** Epoch ms the run has to stop by. */
  deadline?: number;
  now?: () => number;
}

export class RunGuard {
  private size: number | null = null;

  constructor(private readonly options: RunGuardOptions) {}

  /** The size seen at the last checkpoint, if any. */
  get lastSizeBytes(): number | null {
    return this.size;
  }

  get sizeLimitBytes(): number {
    return this.options.sizeLimitBytes;
  }

  get deadline(): number | undefined {
    return this.options.deadline;
  }

  /** Call before each batch of writes. Throws RunStoppedError when the run should stop. */
  async checkpoint(): Promise<void> {
    const { deadline, now = Date.now, sizeLimitBytes } = this.options;
    if (deadline !== undefined && now() >= deadline) {
      throw new RunStoppedError("time_limit", "stopped at the run's time limit; the next run resumes");
    }
    this.size = await this.options.sizeBytes();
    if (this.size >= sizeLimitBytes) {
      throw new RunStoppedError("size_limit", `database is ${formatMb(this.size)}, at or over the ${formatMb(sizeLimitBytes)} limit`);
    }
  }
}

/**
 * A limit from the environment: a plain positive decimal ("430", "0.5"), else the default.
 * The backfill workflow's resume check applies the same rule to SYNC_SIZE_LIMIT_MB in bash,
 * so both sides agree on the limit (keep them in step).
 */
export function positiveLimit(raw: string | undefined, fallback: number): number {
  const text = (raw ?? "").trim();
  if (!/^[0-9]+(\.[0-9]+)?$/.test(text)) return fallback;
  const value = Number(text);
  return value > 0 ? value : fallback;
}

/** Reads SYNC_SIZE_LIMIT_MB and SYNC_TIME_LIMIT_MINUTES, falling back to the defaults above. */
export function guardLimits(source: NodeJS.ProcessEnv, startedAt: number): { sizeLimitBytes: number; deadline: number } {
  const positive = (name: string, fallback: number) => positiveLimit(source[name], fallback);
  return {
    sizeLimitBytes: Math.round(positive("SYNC_SIZE_LIMIT_MB", DEFAULT_SIZE_LIMIT_MB) * MB),
    deadline: startedAt + positive("SYNC_TIME_LIMIT_MINUTES", DEFAULT_TIME_LIMIT_MINUTES) * 60_000,
  };
}

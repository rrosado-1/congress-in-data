/**
 * The sync health check (`npm run health -w @cid/sync`): reads sync_runs and a few counts, in a
 * read-only transaction, and reports each check as OK, a problem or information. The CLI writes
 * the table to the job summary ($GITHUB_STEP_SUMMARY) and exits 1 when any check is a problem, so
 * the workflow run turns red and GitHub's failure notification goes out.
 *
 * It makes no Congress.gov requests and writes nothing: not to the database, not to GitHub.
 */
import type { Queryable } from "./db.js";
import { DEFAULT_SIZE_LIMIT_MB, DEFAULT_TIME_LIMIT_MINUTES, formatMb, positiveLimit } from "./guard.js";
import { selfHealStageLimit } from "./env.js";
import { MAX_QUARANTINE_RETRIES } from "./jobs/votes.js";

export const JOBS = ["incremental", "nightly", "backfill"] as const;

/**
 * A run still 'running' this long past its time limit was killed or lost its connection: runs
 * stop themselves at SYNC_TIME_LIMIT_MINUTES (default 330) and record how they ended, and the
 * margin covers the final writes. The threshold follows the limit, so raising or lowering the one
 * moves the other (the workflows pass the same repository variable to both).
 */
export const STUCK_MARGIN_MINUTES = 30;
export const DEFAULT_STUCK_AFTER_MINUTES = DEFAULT_TIME_LIMIT_MINUTES + STUCK_MARGIN_MINUTES;
/** Failed runs listed for information, though a later run recovered. */
export const RECENT_FAILURE_HOURS = 24;
/** The database size, as a share of the sync's size limit, that counts as a problem. */
export const SIZE_WARN_FRACTION = 0.9;
export const DEFAULT_INCREMENTAL_MAX_HOURS = 2;
/**
 * Bills with stored actions but no stage that count as a problem: by default, more than the
 * nightly's self-heal gives a stage to in one night (SELF_HEAL_STAGE_LIMIT, default 5,000), so a
 * backlog the next night clears doesn't turn the check red. Bills the heal can't derive stay
 * without a stage night after night; the heal reports them in its summary, and they show under
 * "Nightly sections". HEALTH_MAX_UNSTAGED_BILLS overrides the threshold. With the self-heal off
 * (SELF_HEAL_STAGE_LIMIT=0) the threshold is 0: nothing would fix them.
 */
export function defaultMaxUnstagedBills(source: NodeJS.ProcessEnv): number {
  return selfHealStageLimit(source.SELF_HEAL_STAGE_LIMIT);
}
/** Longest error text quoted in the summary. */
const ERROR_CHARS = 200;

export interface RunFact {
  id: number;
  job: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

export interface HealthFacts {
  checkedAt: string;
  /** Each job's latest run by start time. */
  latest: RunFact[];
  lastIncrementalSuccess: string | null;
  /** Failed runs that started within RECENT_FAILURE_HOURS, newest first (at most 20). */
  recentFailures: RunFact[];
  /** Runs still 'running' stuckAfterMinutes after they started. */
  stuck: RunFact[];
  /** The latest nightly run that finished, with its summary. */
  nightly: (RunFact & { summary: Record<string, unknown> | null }) | null;
  quarantined: { total: number; exhausted: number; exhaustedIds: string[] };
  databaseSizeBytes: number;
  unstagedBills: number;
  /** null when the table can't be read. */
  newReports: number | null;
  /**
   * Of the latest BACKFILL_NO_ANSWER_LIMIT backfill runs (not counting abandoned ones), how many
   * ended because Congress.gov didn't answer. At the limit, backfill_pending() stops resuming.
   */
  backfillNoAnswer?: number;
}

/** Same count as backfill_pending()'s cap in supabase/migrations/20261217000000. */
export const BACKFILL_NO_ANSWER_LIMIT = 12;

export interface HealthOptions {
  incrementalMaxHours: number;
  maxUnstagedBills: number;
  /** The nightly's self-heal cap (SELF_HEAL_STAGE_LIMIT), for the check's wording. */
  selfHealLimit: number;
  sizeLimitBytes: number;
  /** SYNC_TIME_LIMIT_MINUTES plus STUCK_MARGIN_MINUTES. */
  stuckAfterMinutes: number;
}

export type CheckStatus = "ok" | "problem" | "info";
export interface CheckResult {
  check: string;
  status: CheckStatus;
  detail: string;
}

/**
 * HEALTH_INCREMENTAL_MAX_HOURS, HEALTH_MAX_UNSTAGED_BILLS (default: SELF_HEAL_STAGE_LIMIT), SYNC_SIZE_LIMIT_MB (the backfill's own
 * limit) and SYNC_TIME_LIMIT_MINUTES (the runs' own limit), read by the same rule the sync uses.
 */
export function healthOptions(source: NodeJS.ProcessEnv): HealthOptions {
  const unstaged = (source.HEALTH_MAX_UNSTAGED_BILLS ?? "").trim();
  return {
    incrementalMaxHours: positiveLimit(source.HEALTH_INCREMENTAL_MAX_HOURS, DEFAULT_INCREMENTAL_MAX_HOURS),
    maxUnstagedBills: /^[0-9]+$/.test(unstaged) ? Number(unstaged) : defaultMaxUnstagedBills(source),
    selfHealLimit: selfHealStageLimit(source.SELF_HEAL_STAGE_LIMIT),
    sizeLimitBytes: Math.round(positiveLimit(source.SYNC_SIZE_LIMIT_MB, DEFAULT_SIZE_LIMIT_MB) * 1024 * 1024),
    stuckAfterMinutes: positiveLimit(source.SYNC_TIME_LIMIT_MINUTES, DEFAULT_TIME_LIMIT_MINUTES) + STUCK_MARGIN_MINUTES,
  };
}

// ---------------------------------------------------------------------------
// Reading.
// ---------------------------------------------------------------------------

type RunRow = { id: string | number; job: string; status: string; started_at: Date | string; finished_at: Date | string | null; error: string | null };

const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());
const runFact = (r: RunRow): RunFact => ({
  id: Number(r.id),
  job: r.job,
  status: r.status,
  startedAt: iso(r.started_at)!,
  finishedAt: iso(r.finished_at),
  error: r.error,
});
const hoursBefore = (at: Date, hours: number) => new Date(at.getTime() - hours * 3_600_000).toISOString();

/** Reads everything the checks need. Only selects; the CLI runs it in a read-only transaction. */
export async function gatherHealth(sql: Queryable, now: Date, stuckAfterMinutes: number = DEFAULT_STUCK_AFTER_MINUTES): Promise<HealthFacts> {
  const latest = await sql<RunRow[]>`
    select distinct on (job) id, job, status, started_at, finished_at, error
    from sync_runs order by job, started_at desc, id desc`;
  const [incremental] = await sql<{ at: Date | string | null }[]>`
    select max(finished_at) as at from sync_runs
    where job = 'incremental' and status in ('succeeded', 'partial') and finished_at is not null`;
  const recentFailures = await sql<RunRow[]>`
    select id, job, status, started_at, finished_at, error from sync_runs
    where status = 'failed' and started_at >= ${hoursBefore(now, RECENT_FAILURE_HOURS)}::timestamptz
    order by started_at desc, id desc limit 20`;
  const stuck = await sql<RunRow[]>`
    select id, job, status, started_at, finished_at, error from sync_runs
    where status = 'running' and started_at < ${hoursBefore(now, stuckAfterMinutes / 60)}::timestamptz
    order by started_at`;
  const [nightly] = await sql<(RunRow & { summary: Record<string, unknown> | null })[]>`
    select id, job, status, started_at, finished_at, error, summary from sync_runs
    where job = 'nightly' and finished_at is not null
    order by started_at desc, id desc limit 1`;
  const [quarantined] = await sql<{ total: string | number; exhausted: string | number; exhausted_ids: string[] | null }[]>`
    select count(*) as total,
      count(*) filter (where quarantine_retries >= ${MAX_QUARANTINE_RETRIES}) as exhausted,
      (array_agg(id order by id) filter (where quarantine_retries >= ${MAX_QUARANTINE_RETRIES}))[1:10] as exhausted_ids
    from votes where status = 'quarantined'`;
  const [size] = await sql<{ bytes: string | number }[]>`select database_size_bytes()::text as bytes`;
  const [unstaged] = await sql<{ n: string | number }[]>`
    select count(*) as n from bills b
    where b.status_stage is null and exists (select 1 from bill_actions a where a.bill_id = b.id)`;
  const [reports] = await sql<{ n: string | number }[]>`select count(*) as n from data_reports where status = 'new'`;
  // The same test as backfill_pending(): a source_unreachable stop, or a failure with Node's
  // timeout or network error text, among the latest runs that weren't abandoned.
  const [noAnswer] = await sql<{ n: string | number }[]>`
    select count(*) filter (where no_answer) as n from (
      select (status = 'partial' and stop_reason = 'source_unreachable')
          or (status = 'failed' and (coalesce(error, '') like '%aborted due to timeout%' or coalesce(error, '') like '%fetch failed%')) as no_answer
      from sync_runs
      where job = 'backfill'
        and not ((status = 'running' and started_at < ${hoursBefore(now, 7)}::timestamptz) or (status = 'failed' and coalesce(error, '') like 'abandoned:%'))
      order by started_at desc
      limit ${BACKFILL_NO_ANSWER_LIMIT}
    ) recent`;

  return {
    checkedAt: now.toISOString(),
    latest: latest.map(runFact),
    lastIncrementalSuccess: iso(incremental?.at ?? null),
    recentFailures: recentFailures.map(runFact),
    stuck: stuck.map(runFact),
    nightly: nightly ? { ...runFact(nightly), summary: nightly.summary ?? null } : null,
    quarantined: {
      total: Number(quarantined?.total ?? 0),
      exhausted: Number(quarantined?.exhausted ?? 0),
      exhaustedIds: quarantined?.exhausted_ids ?? [],
    },
    databaseSizeBytes: Number(size?.bytes ?? 0),
    unstagedBills: Number(unstaged?.n ?? 0),
    newReports: reports ? Number(reports.n) : null,
    backfillNoAnswer: Number(noAnswer?.n ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Judging.
// ---------------------------------------------------------------------------

/** "Dec 2, 2026, 07:36 UTC". */
export function utc(at: string): string {
  const d = new Date(at);
  const date = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(d);
  return `${date}, ${d.toISOString().slice(11, 16)} UTC`;
}

const hoursSince = (at: string, now: string) => (Date.parse(now) - Date.parse(at)) / 3_600_000;
const ago = (at: string, now: string) => {
  const h = hoursSince(at, now);
  return h < 1 ? `${Math.max(0, Math.round(h * 60))} minutes ago` : `${h.toFixed(1)} hours ago`;
};
/** First line of an error, trimmed, so the summary quotes what failed without a stack or a payload. */
export function shortError(error: string | null): string {
  if (!error) return "no error recorded";
  const line = error.split("\n")[0]!.trim();
  return line.length > ERROR_CHARS ? `${line.slice(0, ERROR_CHARS - 1)}…` : line;
}
const runLabel = (r: RunFact) => `${r.job} #${r.id}`;
/** "6 hours", "5.5 hours", "45 minutes". */
const duration = (minutes: number) => (minutes >= 60 ? `${Number((minutes / 60).toFixed(2))} hours` : `${Number(minutes.toFixed(1))} minutes`);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** Problems recorded in a nightly run's summary sections; the run itself can still have succeeded. */
export function nightlySectionErrors(summary: Record<string, unknown> | null): string[] {
  if (!summary) return [];
  const section = (key: string) => (summary[key] && typeof summary[key] === "object" ? (summary[key] as Record<string, unknown>) : null);
  const errors: string[] = [];
  const committees = section("committees");
  if (typeof committees?.error === "string") errors.push(`committees: ${shortError(committees.error)}`);
  // The roster was written, but with the names already stored: Congress.gov's list failed.
  if (typeof committees?.congressGovError === "string") errors.push(`committees: Congress.gov's list failed, stored names kept (${shortError(committees.congressGovError)})`);
  const roster = committees?.roster && typeof committees.roster === "object" ? (committees.roster as Record<string, unknown>) : null;
  // A written roster that left out members who left at the changeover: congress-legislators' file
  // still names them, so it's partly the old Congress's. The store counts them every night, so this
  // shows from the night the gate's cutoff passes until the file drops them, not that night alone.
  // A roster held back for them (before the cutoff) is the gate working, not a problem.
  const left = typeof roster?.endedAtChangeover === "number" ? roster.endedAtChangeover : 0;
  if (roster?.written === true && (left > 0 || roster.warning === "gate_cutoff_passed")) {
    errors.push(`committees: congress-legislators' file still names ${plural(left, "member")} who left at the changeover; the roster was written without them`);
  }
  for (const key of ["party_stats", "activity_feed"]) {
    const s = section(key);
    if (s?.refreshed === false) errors.push(`${key}: ${shortError(typeof s.error === "string" ? s.error : null)}`);
  }
  const law = section("law_check");
  if (typeof law?.error === "string") errors.push(`law_check: ${shortError(law.error)}`);
  else if (typeof law?.notBecameLaw === "number" && law.notBecameLaw > 0) {
    errors.push(`law_check: ${plural(law.notBecameLaw, "law")} stored at another stage than Became law`);
  }
  // The self-heal: an error, or bills it couldn't give a stage (they'd stay without one every night).
  const heal = section("stage_heal");
  if (typeof heal?.error === "string") errors.push(`stage_heal: ${shortError(heal.error)}`);
  else if (typeof heal?.failed === "number" && heal.failed > 0) {
    const ids = Array.isArray(heal.failedIds) ? ` (${(heal.failedIds as unknown[]).slice(0, 5).join(", ")})` : "";
    errors.push(`stage_heal: ${plural(heal.failed, "bill")} with actions couldn't be given a stage${ids}`);
  }
  const status = section("bill_status");
  if (typeof status?.failed === "number" && status.failed > 0) errors.push(`bill_status: ${plural(status.failed, "bill")} failed to recompute`);
  return errors;
}

export function evaluateHealth(facts: HealthFacts, options: HealthOptions): CheckResult[] {
  const now = facts.checkedAt;
  const results: CheckResult[] = [];

  // 1. Each job's latest run.
  const failedLatest = facts.latest.filter((r) => r.status === "failed");
  const seen = facts.latest.map((r) => `${r.job} ${r.status}${r.finishedAt ? ` ${ago(r.finishedAt, now)}` : ` since ${utc(r.startedAt)}`}`);
  const never = JOBS.filter((j) => !facts.latest.some((r) => r.job === j));
  // A backfill that keeps stopping because Congress.gov doesn't answer ends partial, not failed, so
  // it would look fine here; at the limit the hourly resume gives up, so it's a problem.
  const noAnswerStuck = (facts.backfillNoAnswer ?? 0) >= BACKFILL_NO_ANSWER_LIMIT;
  const stuckNote = `the last ${BACKFILL_NO_ANSWER_LIMIT} backfill runs stopped because Congress.gov didn't answer; the hourly resume has stopped until a backfill is started by hand`;
  const problems = [
    ...failedLatest.map((r) => `${runLabel(r)} failed at ${utc(r.finishedAt ?? r.startedAt)}: ${shortError(r.error)}`),
    ...(noAnswerStuck ? [stuckNote] : []),
  ];
  results.push({
    check: "Latest run of each job",
    status: problems.length > 0 ? "problem" : "ok",
    detail: problems.length > 0 ? problems.join("; ") : [...seen, ...never.map((j) => `${j}: no runs yet`)].join("; ") || "no runs yet",
  });

  // 2. The incremental sync keeps the site current.
  const inc = facts.lastIncrementalSuccess;
  const incFresh = inc !== null && hoursSince(inc, now) <= options.incrementalMaxHours;
  results.push({
    check: "Incremental sync is recent",
    status: incFresh ? "ok" : "problem",
    detail: inc
      ? `last succeeded ${ago(inc, now)} (${utc(inc)}); the limit is ${options.incrementalMaxHours} hours`
      : "no incremental run has ever succeeded",
  });

  // 3. Runs that never finished.
  results.push({
    check: "Runs stuck running",
    status: facts.stuck.length > 0 ? "problem" : "ok",
    detail:
      facts.stuck.length > 0
        ? facts.stuck.map((r) => `${runLabel(r)} running since ${utc(r.startedAt)}`).join("; ")
        : `none running over ${duration(options.stuckAfterMinutes)}`,
  });

  // 4. Sections of the nightly run that record their own errors.
  const n = facts.nightly;
  const sectionErrors = nightlySectionErrors(n?.summary ?? null);
  results.push({
    check: "Nightly sections",
    status: sectionErrors.length > 0 ? "problem" : n ? "ok" : "info",
    detail: n
      ? sectionErrors.length > 0
        ? `${runLabel(n)} (${utc(n.finishedAt!)}): ${sectionErrors.join("; ")}`
        : `${runLabel(n)} (${utc(n.finishedAt!)}): no section errors`
      : "no nightly run has finished yet",
  });

  // 5. Room under the free plan.
  const share = options.sizeLimitBytes > 0 ? facts.databaseSizeBytes / options.sizeLimitBytes : 0;
  results.push({
    check: "Database size",
    status: share > SIZE_WARN_FRACTION ? "problem" : "ok",
    detail: `${formatMb(facts.databaseSizeBytes)} of the ${formatMb(options.sizeLimitBytes)} limit (${Math.round(share * 100)}%; a problem over ${Math.round(SIZE_WARN_FRACTION * 100)}%)`,
  });

  // 6. Quarantined votes are hidden from the site; the nightly run retries each up to MAX_QUARANTINE_RETRIES times.
  const q = facts.quarantined;
  results.push({
    check: "Quarantined votes",
    status: q.exhausted > 0 ? "problem" : q.total > 0 ? "info" : "ok",
    detail:
      q.exhausted > 0
        ? `${plural(q.exhausted, "vote")} still quarantined after ${MAX_QUARANTINE_RETRIES} retries: ${q.exhaustedIds.join(", ")}${q.exhausted > q.exhaustedIds.length ? ", …" : ""}` +
          (q.total > q.exhausted ? `; ${(q.total - q.exhausted).toLocaleString("en-US")} more being retried` : "")
        : q.total > 0
          ? `${plural(q.total, "vote")} quarantined, still being retried nightly`
          : "none",
  });

  // 7. Bills that have actions but no derived stage.
  results.push({
    check: "Bills with actions but no stage",
    status: facts.unstagedBills > options.maxUnstagedBills ? "problem" : "ok",
    detail:
      `${plural(facts.unstagedBills, "bill")} (a problem over ${options.maxUnstagedBills.toLocaleString("en-US")}; ` +
      (options.selfHealLimit > 0 ? `the nightly gives up to ${options.selfHealLimit.toLocaleString("en-US")} a stage)` : "the nightly self-heal is off)") +
      (facts.unstagedBills > options.maxUnstagedBills ? "; run Sync maintenance with task status" : ""),
  });

  // 8. Failed runs a later run may have recovered from: listed, not alarmed on.
  const latestIds = new Set(failedLatest.map((r) => r.id));
  const earlier = facts.recentFailures.filter((r) => !latestIds.has(r.id));
  results.push({
    check: `Other failed runs in the last ${RECENT_FAILURE_HOURS} hours`,
    status: "info",
    detail: earlier.length > 0 ? earlier.map((r) => `${runLabel(r)} at ${utc(r.finishedAt ?? r.startedAt)}: ${shortError(r.error)}`).join("; ") : "none",
  });

  // 9. Reports from the site's form, so a new one gets noticed.
  results.push({
    check: "New reports",
    status: "info",
    detail: facts.newReports === null ? "couldn't be read" : facts.newReports > 0 ? `${plural(facts.newReports, "report")} with status new in data_reports` : "none",
  });

  return results;
}

// ---------------------------------------------------------------------------
// Writing.
// ---------------------------------------------------------------------------

const STATUS_TEXT: Record<CheckStatus, string> = { ok: "OK", problem: "**Problem**", info: "Info" };

/** Markdown table cells: no pipes, line breaks or HTML from error text. */
export function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderSummary(results: CheckResult[], checkedAt: string): string {
  const problems = results.filter((r) => r.status === "problem").length;
  return [
    `## Sync health: ${problems === 0 ? "all checks pass" : plural(problems, "problem")}`,
    "",
    `Checked ${utc(checkedAt)}.`,
    "",
    "| Check | Result | Detail |",
    "| --- | --- | --- |",
    ...results.map((r) => `| ${cell(r.check)} | ${STATUS_TEXT[r.status]} | ${cell(r.detail)} |`),
    "",
  ].join("\n");
}

/** The summary when the database couldn't be read at all. */
export function renderUnreadable(error: unknown, checkedAt: string): string {
  return [`## Sync health: couldn't read the database`, "", `Checked ${utc(checkedAt)}.`, "", cell(shortError(error instanceof Error ? error.message : String(error))), ""].join("\n");
}

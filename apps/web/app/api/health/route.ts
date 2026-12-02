import { getSupabase } from "@/lib/supabase";
import { healthReport, readSyncStatus, staleAfterHours, type HealthReport } from "@/lib/sync-status";

/** Read on every request; never cached by Next.js, Vercel or a browser. */
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/health: whether the data is fresh, for a person or a monitor.
 * 200 with ok: true while the incremental sync has succeeded within STALE_AFTER_HOURS (default 6);
 * 503 with ok: false and a reason otherwise. Returns each job's latest and latest successful run,
 * with only the columns visitors can read (id, status, started_at, finished_at).
 */
export async function GET() {
  const hours = staleAfterHours();
  const now = Date.now();
  const down = (reason: NonNullable<HealthReport["reason"]>): Response =>
    Response.json(
      { ok: false, reason, checked_at: new Date(now).toISOString(), stale_after_hours: hours, last_update: null, jobs: {} } satisfies HealthReport,
      { status: 503, headers: NO_STORE },
    );

  const db = getSupabase([], { cache: false });
  if (!db) return down("not_configured");

  let report: HealthReport;
  try {
    report = healthReport(await readSyncStatus(db), now, hours);
  } catch (error) {
    // The message stays in the server log; the response says only that the read failed.
    console.error("health: sync_runs read failed", error);
    return down("database_unavailable");
  }
  return Response.json(report, { status: report.ok ? 200 : 503, headers: NO_STORE });
}

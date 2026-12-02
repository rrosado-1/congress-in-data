import { stampTime } from "@/lib/format";
import { getSupabase, SYNC_STATUS_TAG } from "@/lib/supabase";
import { readSyncStatus, staleAfterHours, type JobStatus, type RunRow, type SyncJob } from "@/lib/sync-status";

const JOB_TEXT: Record<SyncJob, { name: string; does: string }> = {
  incremental: { name: "Incremental", does: "New votes and bill changes (set to run every 30 minutes)" },
  nightly: { name: "Nightly", does: "Rechecks the last week, committees and party statistics" },
  backfill: { name: "Backfill", does: "Loads earlier votes and bills, an hour at a time" },
};

const STATUS_TEXT: Record<string, string> = {
  succeeded: "Succeeded",
  partial: "Partial",
  failed: "Failed",
  running: "Running",
};

/** "Succeeded, Dec 2, 2026, 6:13 AM ET" or "Running since …". */
export function runText(run: RunRow | null): string {
  if (!run) return "None yet";
  const status = STATUS_TEXT[run.status] ?? run.status;
  if (run.status === "running" || !run.finished_at) return `${status} since ${stampTime(run.started_at)}`;
  return `${status}, ${stampTime(run.finished_at)}`;
}

/**
 * The "Data status" panel on /data: each sync job's latest run and latest successful run.
 * Cached under the sync-status tag, which the sync revalidates after every run.
 */
export async function DataStatus() {
  const db = getSupabase([SYNC_STATUS_TAG]);
  let jobs: JobStatus[] | null = null;
  if (db) {
    try {
      jobs = await readSyncStatus(db);
    } catch (error) {
      console.error("data status: sync_runs read failed", error);
    }
  }
  const hours = staleAfterHours();

  return (
    <section id="status" style={{ marginTop: 32 }}>
      <h2>Data status</h2>
      {jobs ? (
        <table className="stack">
          <thead>
            <tr>
              <th>Sync job</th>
              <th>Latest run</th>
              <th>Latest successful run</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.job}>
                <td data-l="Sync job">
                  <span>
                    <b>{JOB_TEXT[j.job].name}</b>
                    <span className="q" style={{ display: "block" }}>{JOB_TEXT[j.job].does}</span>
                  </span>
                </td>
                <td data-l="Latest run">{runText(j.latest)}</td>
                <td data-l="Latest successful run">{runText(j.lastSuccess)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>The sync status isn&apos;t available right now.</p>
      )}
      <p className="note" style={{ marginTop: 10, maxWidth: "68ch" }}>
        A partial run stopped early, usually at its request budget, and the next run picks up where it left off. Pages show a
        notice when no job has finished successfully for {hours} hours. The JSON status at <a href="/api/health">/api/health</a>{" "}
        is stricter: it reports a problem when the incremental job hasn&apos;t succeeded for {hours} hours, even if another job has.
      </p>
    </section>
  );
}

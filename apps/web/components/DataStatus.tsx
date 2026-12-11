import { stampTime } from "@/lib/format";
import { getSupabase, SYNC_STATUS_TAG } from "@/lib/supabase";
import { readSyncStatus, staleAfterHours, type JobStatus, type RunRow, type SyncJob } from "@/lib/sync-status";

export const JOB_TEXT: Record<SyncJob, { name: string; does: string }> = {
  incremental: { name: "Latest votes and bills", does: "New roll calls and bill changes, checked every 30 minutes" },
  nightly: { name: "Overnight check", does: "Rechecks the past week, members, committees and party statistics" },
  backfill: { name: "Earlier bills", does: "Adds votes and bills from earlier in the Congress, once an hour" },
};

const STATUS_TEXT: Record<string, string> = {
  succeeded: "Finished",
  partial: "Partly finished",
  failed: "Didn't finish",
  running: "In progress",
};

/** "Finished, Dec 2, 2026, 6:13 AM ET" or "In progress since …". */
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
              <th>Update</th>
              <th>Latest attempt</th>
              <th>Last finished</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.job}>
                <td data-l="Update">
                  <span>
                    <b>{JOB_TEXT[j.job].name}</b>
                    <span className="q" style={{ display: "block" }}>{JOB_TEXT[j.job].does}</span>
                  </span>
                </td>
                <td data-l="Latest attempt">{runText(j.latest)}</td>
                <td data-l="Last finished">{runText(j.lastSuccess)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>Update times aren&apos;t available right now.</p>
      )}
      <p className="note" style={{ marginTop: 10, maxWidth: "68ch" }}>
        A partly finished update stopped early, and the next one picks up where it left off. If no update has finished for{" "}
        {hours} hours, every page shows a notice that the data may be out of date.
      </p>
    </section>
  );
}

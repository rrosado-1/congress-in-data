/**
 * Tells the site which cache tags changed, e.g. ["votes", "vote:s-119-1-123", "member:A000370"].
 * Skipped (not an error) until REVALIDATE_URL and REVALIDATE_SECRET are set.
 */
import { log } from "./log.js";
import { fetchWithRetry } from "./http.js";

/** The site's "Updated" stamps read sync_runs under this tag; revalidated after every run. */
export const SYNC_STATUS_TAG = "sync-status";

export async function revalidate(tags: string[], url?: string, secret?: string): Promise<void> {
  if (tags.length === 0) return;
  if (!url || !secret) {
    log("info", "revalidation skipped: REVALIDATE_URL or REVALIDATE_SECRET not set", { tags: tags.length });
    return;
  }
  for (let i = 0; i < tags.length; i += 500) {
    const batch = tags.slice(i, i + 500);
    const response = await fetchWithRetry(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ tags: batch }),
    });
    if (!response.ok) throw new Error(`revalidate failed: HTTP ${response.status}`);
  }
}

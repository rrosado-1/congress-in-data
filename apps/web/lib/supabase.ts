import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/** How long a cached read may be served before it's refetched, when no sync revalidates it sooner. */
export const REVALIDATE_SECONDS = 3600;

/** Cache tag for sync_runs reads (the "Updated" stamps); the sync revalidates it after every run. */
export const SYNC_STATUS_TAG = "sync-status";

/**
 * Read-only Supabase client for server components.
 * Uses the publishable key (or the legacy anon key); row-level security allows select on
 * published data only. Reads are cached by Next.js under the given tags, which the sync job
 * revalidates after each run ("votes", "vote:h-119-1-17", "members", "sync-status").
 * Returns null until the Supabase env vars are set, so pages can render placeholders.
 * With { cache: false } reads skip Next.js's data cache: for reads keyed by free text (a bills
 * search), where caching would only add a cache entry per search.
 */
export function getSupabase(tags: string[] = [], options: { cache?: boolean } = {}): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) =>
        options.cache === false
          ? fetch(input, { ...init, cache: "no-store" })
          : fetch(input, { ...init, cache: "force-cache", next: { revalidate: REVALIDATE_SECONDS, tags: ["db", ...tags] } }),
    },
  });
}

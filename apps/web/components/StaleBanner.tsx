"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { isStale } from "@/lib/sync-status";

/** Re-checks once a minute, and when the tab comes back into view. */
function subscribe(onChange: () => void): () => void {
  const timer = setInterval(onChange, 60_000);
  document.addEventListener("visibilitychange", onChange);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onChange);
  };
}

/**
 * "The data may be out of date" when the last sync finished more than `hours` ago.
 *
 * Decided in the visitor's browser, against their clock: a cached page is never re-rendered while
 * syncs are stopped (nothing revalidates it), so a check made on the server would freeze at the
 * last render. The server, and the browser's first render while hydrating, always render nothing
 * (getServerSnapshot), so the markup matches; the banner appears after hydration only when the
 * data is stale. With fresh data it never renders.
 */
export function StaleBanner({ at, when, hours }: { at: string | null; when: string; hours: number }) {
  const stale = useSyncExternalStore(
    subscribe,
    () => isStale(at, Date.now(), hours),
    () => false,
  );
  if (!stale) return null;
  return (
    <div className="stale" role="status">
      <div className="wrap">
        The data may be out of date: the last update was {when}. <Link href="/data#status">Data status</Link>
      </div>
    </div>
  );
}

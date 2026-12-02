"use client";

import Link from "next/link";
import { useEffect, useState, useSyncExternalStore } from "react";
import { stampTime } from "@/lib/format";
import { confirmStale, isStale, type BannerState } from "@/lib/sync-status";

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
 * Decided in the visitor's browser, against their clock. `at` comes from the page's cached render,
 * which can be older than the data (a rarely visited page keeps the time of its last render), so a
 * stale `at` only prompts a check: the browser reads the current time from /api/health, uncached,
 * and shows the banner only if that time is stale too. If the check fails, it shows a shorter
 * notice with no time. A fresh time from the check replaces `at`, so the banner reappears only once
 * that time goes stale as well.
 *
 * The server, and the browser's first render while hydrating, always render nothing
 * (getServerSnapshot), so the markup matches; with fresh data no check is made.
 */
export function StaleBanner({ at, hours }: { at: string | null; hours: number }) {
  // The newest time known: the page's, or a fresher one a check found.
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const knownAt = checkedAt && (!at || Date.parse(checkedAt) > Date.parse(at)) ? checkedAt : at;
  const [result, setResult] = useState<BannerState | null>(null);
  const looksStale = useSyncExternalStore(
    subscribe,
    () => isStale(knownAt, Date.now(), hours),
    () => false,
  );

  useEffect(() => {
    if (!looksStale) return;
    let live = true;
    void confirmStale(fetch, Date.now(), hours).then((state) => {
      if (!live) return;
      // A fresh time from the check replaces the page's own, which ends this check until it, too,
      // goes stale (then the browser checks again).
      if (state.kind === "fresh") setCheckedAt(state.at);
      setResult(state);
    });
    return () => {
      live = false;
    };
  }, [looksStale, hours]);

  if (!looksStale || !result || result.kind === "fresh") return null;
  return (
    <div className="stale" role="status">
      <div className="wrap">
        {result.kind === "stale" ? <>The data may be out of date: the last update was {stampTime(result.at)}. </> : <>The data may be out of date. </>}
        <Link href="/data#status">Data status</Link>
      </div>
    </div>
  );
}

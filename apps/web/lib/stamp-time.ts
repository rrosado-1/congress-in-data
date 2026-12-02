/**
 * "Dec 1, 2026, 3:12 PM ET". On its own, with no imports, so the client components that show a
 * time (the stale-data banner) don't pull lib/format and the bill helpers it imports into the
 * browser bundle. lib/format re-exports it.
 */
export function stampTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso)) + " ET";
}

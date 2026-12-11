import { stampTime } from "@/lib/format";

/** Freshness stamp: when the data on the page was last synced from the official sources. */
export function Stamp({ what, at }: { what: string; at: string | null }) {
  return <span className="stamp">{at ? `${what} updated ${stampTime(at)}` : `${what}: not updated yet`}</span>;
}

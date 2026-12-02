/**
 * Setup check: confirms secrets, database schema and every data source are reachable.
 * Run it once after adding the GitHub secrets (Actions > "Sync check" > Run workflow),
 * or locally with `npm run sync:check`. Uses 1 Congress.gov request. Writes nothing.
 *
 * It also probes the next session's addresses (senate.gov's vote menu and the Clerk's first roll
 * call of the next year), report-only: before the session's first vote they answer "no votes
 * yet", which is expected and doesn't fail the check; only a server error or an unexpected answer
 * is flagged, as a warning. Run it on December 30 to confirm the new Congress's addresses.
 * In the first days of a session, before its first vote, the current-session probes fall back to
 * the previous session's files.
 */
import { log } from "../log.js";
import { userAgent } from "../http.js";
import { congressLegislatorsFiles } from "../sources/congress-legislators.js";
import { houseRollCallUrl } from "../sources/house-clerk.js";
import { senateVoteMenuUrl } from "../sources/senate.js";
import { currentCongress, sessionYear } from "../normalize.js";
import { nextSession, previousSession, sessionLabel } from "../sessions.js";
import type { JobContext } from "./context.js";

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  /** Report-only: logged, never fails the check. */
  reportOnly?: boolean;
}

/** What a source address answered. */
export type ProbeResult =
  | { kind: "ok" }
  /** Doesn't exist yet: 404, the Clerk's "Error sanitizing file" page, or senate.gov's HTML page. */
  | { kind: "empty"; detail: string }
  /** A server error, or an answer that's neither the file nor a known "not found" page. */
  | { kind: "error"; detail: string };

/** Classifies a response to a source address. Pure, for tests. */
export function classifyProbe(status: number, body: string, expectRoot: string): ProbeResult {
  if (status === 404) return { kind: "empty", detail: "HTTP 404" };
  if (status < 200 || status >= 300) return { kind: "error", detail: `HTTP ${status}` };
  if (body.includes(`<${expectRoot}`)) return { kind: "ok" };
  if (/^\s*<xml>\s*Error sanitizing file/i.test(body)) return { kind: "empty", detail: "the Clerk's \"Error sanitizing file\" page" };
  if (/<html[\s>]/i.test(body)) return { kind: "empty", detail: "an HTML page instead of the XML file" };
  return { kind: "error", detail: `no <${expectRoot}> element and not a known "not found" page` };
}

export async function runCheck(ctx: JobContext, now = ctx.now()): Promise<boolean> {
  const { congress, session, year } = currentCongress(now);
  const headers = { "user-agent": userAgent(ctx.env.contactUrl) };
  const results: CheckResult[] = [];

  const attempt = async (name: string, fn: () => Promise<string>, reportOnly = false) => {
    try {
      results.push({ name, ok: true, detail: await fn(), reportOnly });
    } catch (error) {
      results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error), reportOnly });
    }
  };

  await attempt("database", async () => {
    const [row] = await ctx.sql<{ tables: number }[]>`
      select count(*)::int as tables from information_schema.tables
      where table_schema = 'public' and table_name in ('members', 'votes', 'member_votes', 'bills', 'sync_runs', 'election_votes')`;
    if (row?.tables !== 6) throw new Error("schema missing: apply supabase/migrations first");
    return "connected, schema present";
  });

  await attempt("congress.gov api key", async () => {
    const { data, error, response } = await ctx.congressGov.GET("/congress/current");
    if (error || !response.ok) throw new Error(`HTTP ${response.status}`);
    return `ok (${JSON.stringify(data).length} bytes)`;
  });

  const probe = async (url: string, expectRoot: string): Promise<ProbeResult> => {
    await (url.includes("senate.gov") ? ctx.senateThrottle : ctx.xmlThrottle).wait();
    try {
      const response = await ctx.fetchImpl(url, { headers });
      return classifyProbe(response.status, await response.text(), expectRoot);
    } catch (error) {
      return { kind: "error", detail: error instanceof Error ? error.message : String(error) };
    }
  };

  /** The current session's file, or the previous session's when the current one has no votes yet. */
  const current = async (urlFor: (c: number, s: number, y: number) => string, expectRoot: string) => {
    const url = urlFor(congress, session, year);
    const result = await probe(url, expectRoot);
    if (result.kind === "ok") return `ok ${url}`;
    if (result.kind === "error") throw new Error(`${result.detail} for ${url}`);
    const prev = previousSession({ congress, session });
    const prevUrl = urlFor(prev.congress, prev.session, sessionYear(prev.congress, prev.session));
    const before = await probe(prevUrl, expectRoot);
    if (before.kind !== "ok") throw new Error(`${url}: ${result.detail}; and the previous session's ${prevUrl}: ${before.detail}`);
    return `no votes yet in ${sessionLabel({ congress, session })} (${result.detail}); ok ${prevUrl}`;
  };

  await attempt("senate.gov vote menu", () => current((c, s) => senateVoteMenuUrl(c, s), "vote_summary"));
  await attempt("clerk.house.gov roll call", () => current((_c, _s, y) => houseRollCallUrl(y, 1), "rollcall-vote"));
  await attempt("congress-legislators", async () => {
    const response = await ctx.fetchImpl(congressLegislatorsFiles.legislatorsCurrent, { headers });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const people = (await response.json()) as unknown[];
    return `ok (${people.length} current legislators)`;
  });

  // The next session's addresses: report-only.
  const next = nextSession({ congress, session });
  const nextYear = sessionYear(next.congress, next.session);
  const upcoming = async (url: string, expectRoot: string) => {
    const result = await probe(url, expectRoot);
    if (result.kind === "ok") return `has votes already: ${url}`;
    if (result.kind === "empty") return `answers as expected before the first vote (${result.detail}): ${url}`;
    throw new Error(`${result.detail} for ${url}`);
  };
  await attempt(`next session ${sessionLabel(next)}: senate.gov vote menu`, () => upcoming(senateVoteMenuUrl(next.congress, next.session), "vote_summary"), true);
  await attempt(`next session ${sessionLabel(next)}: clerk.house.gov roll call`, () => upcoming(houseRollCallUrl(nextYear, 1), "rollcall-vote"), true);

  for (const r of results) {
    const level = r.ok ? "info" : r.reportOnly ? "warn" : "error";
    log(level, `check ${r.name}: ${r.ok ? "ok" : r.reportOnly ? "unexpected answer (report only)" : "FAILED"}`, { detail: r.detail });
  }
  return results.every((r) => r.ok || r.reportOnly);
}

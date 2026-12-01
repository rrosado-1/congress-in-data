/**
 * Setup check: confirms secrets, database schema and every data source are reachable.
 * Run it once after adding the GitHub secrets (Actions > "Sync check" > Run workflow),
 * or locally with `npm run sync:check`. Uses 1 Congress.gov request. Writes nothing.
 */
import { log } from "../log.js";
import { userAgent } from "../http.js";
import { congressLegislatorsFiles } from "../sources/congress-legislators.js";
import { houseRollCallUrl } from "../sources/house-clerk.js";
import { senateVoteMenuUrl } from "../sources/senate.js";
import { currentCongress } from "../normalize.js";
import type { JobContext } from "./context.js";
import { probe } from "../probe.js";

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export async function runCheck(ctx: JobContext, now = new Date()): Promise<boolean> {
  const { congress, session, year } = currentCongress(now);
  const headers = { "user-agent": userAgent(ctx.env.contactUrl) };
  const results: CheckResult[] = [];

  const attempt = async (name: string, fn: () => Promise<string>) => {
    try {
      results.push({ name, ok: true, detail: await fn() });
    } catch (error) {
      results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  };

  await attempt("database", async () => {
    const [row] = await ctx.sql<{ tables: number }[]>`
      select count(*)::int as tables from information_schema.tables
      where table_schema = 'public' and table_name in ('members', 'votes', 'member_votes', 'bills', 'sync_runs')`;
    if (row?.tables !== 5) throw new Error("schema missing: apply supabase/migrations first");
    return "connected, schema present";
  });

  await attempt("congress.gov api key", async () => {
    const { data, error, response } = await ctx.congressGov.GET("/congress/current");
    if (error || !response.ok) throw new Error(`HTTP ${response.status}`);
    return `ok (${JSON.stringify(data).length} bytes)`;
  });

  const xml = async (url: string, expectRoot: string) => {
    await ctx.xmlThrottle.wait();
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    const body = await response.text();
    if (!body.includes(`<${expectRoot}`)) throw new Error(`no <${expectRoot}> element in ${url}`);
    return `ok ${url}`;
  };

  await attempt("senate.gov vote menu", () => xml(senateVoteMenuUrl(congress, session), "vote_summary"));
  await attempt("clerk.house.gov roll call", () => xml(houseRollCallUrl(year, 1), "rollcall-vote"));
  await attempt("congress-legislators", async () => {
    const response = await fetch(congressLegislatorsFiles.legislatorsCurrent, { headers });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const people = (await response.json()) as unknown[];
    return `ok (${people.length} current legislators)`;
  });

  await probe(ctx);
  for (const r of results) log(r.ok ? "info" : "error", `check ${r.name}: ${r.ok ? "ok" : "FAILED"}`, { detail: r.detail });
  return results.every((r) => r.ok);
}

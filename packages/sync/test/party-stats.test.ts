import { describe, expect, it } from "vitest";
import type { Queryable } from "../src/db.js";
import { PARTY_STATS_TAG, PARTY_STATS_VIEWS, partyStatsAffected, refreshPartyStatsForRun } from "../src/party-stats.js";

/** A stand-in for the sync's connection that answers refresh_party_stats() or fails. */
function fakeSql(answer: { concurrently: boolean; rows: number } | Error) {
  const queries: string[] = [];
  const sql = ((strings: TemplateStringsArray) => {
    queries.push(strings.join("?"));
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(PARTY_STATS_VIEWS.map((v) => ({ view_name: v, refreshed_concurrently: answer.concurrently, view_rows: String(answer.rows) })));
  }) as unknown as Queryable;
  return { sql, queries };
}

describe("when the party statistics are refreshed", () => {
  it("follows the tags of stored votes, not bills or members", () => {
    expect(partyStatsAffected(["votes"])).toBe(true);
    expect(partyStatsAffected(["vote:s-119-2-80"])).toBe(true);
    expect(partyStatsAffected(["bills", "bill:119-hr-1", "members", "sync-status", "feed"])).toBe(false);
    expect(partyStatsAffected([])).toBe(false);
  });

  it("skips a run that changed no votes", async () => {
    const { sql, queries } = fakeSql({ concurrently: true, rows: 10 });
    const summary: Record<string, unknown> = {};
    expect(await refreshPartyStatsForRun(sql, { changedTags: ["bills", "bill:119-hr-1"], summary })).toEqual([]);
    expect(queries).toEqual([]);
    expect(summary).toEqual({});
  });

  it("refreshes after a run that changed votes, adds the tag and records each view", async () => {
    const { sql, queries } = fakeSql({ concurrently: true, rows: 1650 });
    const summary: Record<string, unknown> = {};
    let t = 1000;
    const tags = await refreshPartyStatsForRun(sql, { changedTags: new Set(["votes", "vote:h-119-2-50"]), summary, now: () => (t += 900) });
    expect(tags).toEqual([PARTY_STATS_TAG]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("refresh_party_stats()");
    expect(summary.party_stats).toEqual({
      refreshed: true,
      views: PARTY_STATS_VIEWS.map((view) => ({ view, concurrently: true, rows: 1650 })),
      ms: 900,
    });
  });

  it("refreshes the nightly run even when nothing changed", async () => {
    const { sql } = fakeSql({ concurrently: false, rows: 0 });
    expect(await refreshPartyStatsForRun(sql, { changedTags: [], force: true })).toEqual([PARTY_STATS_TAG]);
  });

  it("logs and records a failed refresh without failing the run or sending the tag", async () => {
    const { sql } = fakeSql(new Error("canceling statement due to statement timeout"));
    const summary: Record<string, unknown> = {};
    await expect(refreshPartyStatsForRun(sql, { changedTags: ["votes"], summary, now: () => 0 })).resolves.toEqual([]);
    expect(summary.party_stats).toEqual({ refreshed: false, ms: 0, error: "canceling statement due to statement timeout" });
  });
});

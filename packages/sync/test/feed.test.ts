import { describe, expect, it } from "vitest";
import type { Queryable } from "../src/db.js";
import { FEED_TAG, feedAffected, refreshFeedForRun } from "../src/feed.js";

/** A stand-in for the sync's connection that answers refresh_activity_feed() or fails. */
function fakeSql(answer: { concurrently: boolean; rows: number } | Error) {
  const queries: string[] = [];
  const sql = ((strings: TemplateStringsArray) => {
    queries.push(strings.join("?"));
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve([{ refreshed_concurrently: answer.concurrently, feed_rows: String(answer.rows) }]);
  }) as unknown as Queryable;
  return { sql, queries };
}

describe("when the feed is refreshed", () => {
  it("follows the tags of stored votes and bills", () => {
    expect(feedAffected(["votes", "vote:h-119-1-5"])).toBe(true);
    expect(feedAffected(["bill:119-hr-1"])).toBe(true);
    expect(feedAffected(["bills"])).toBe(true);
    expect(feedAffected(["members", "sync-status"])).toBe(false);
    expect(feedAffected([])).toBe(false);
  });

  it("skips a run that changed no votes or bills", async () => {
    const { sql, queries } = fakeSql({ concurrently: true, rows: 10 });
    const summary: Record<string, unknown> = {};
    expect(await refreshFeedForRun(sql, { changedTags: ["members"], summary })).toEqual([]);
    expect(queries).toEqual([]);
    expect(summary).toEqual({});
  });

  it("refreshes after a run that changed votes, adds the feed tag and records it", async () => {
    const { sql, queries } = fakeSql({ concurrently: true, rows: 4210 });
    const summary: Record<string, unknown> = {};
    let t = 1000;
    const tags = await refreshFeedForRun(sql, { changedTags: new Set(["votes", "vote:s-119-2-80"]), summary, now: () => (t += 250) });
    expect(tags).toEqual([FEED_TAG]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("refresh_activity_feed()");
    expect(summary.activity_feed).toEqual({ refreshed: true, concurrently: true, rows: 4210, ms: 250 });
  });

  it("refreshes the nightly run even when nothing changed", async () => {
    const { sql } = fakeSql({ concurrently: false, rows: 0 });
    expect(await refreshFeedForRun(sql, { changedTags: [], force: true })).toEqual([FEED_TAG]);
  });

  it("logs and records a failed refresh without failing the run or sending the tag", async () => {
    const { sql } = fakeSql(new Error("canceling statement due to lock timeout"));
    const summary: Record<string, unknown> = {};
    await expect(refreshFeedForRun(sql, { changedTags: ["bills"], summary, now: () => 0 })).resolves.toEqual([]);
    expect(summary.activity_feed).toEqual({ refreshed: false, ms: 0, error: "canceling statement due to lock timeout" });
  });
});

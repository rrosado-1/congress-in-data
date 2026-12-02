import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The committee page's reads against a stand-in API: the stints request carries the snapshot day,
 * so its cache entry can't outlive the snapshot read it's paired with, and the funnel's unknown
 * stages come from committee_unstaged_referrals.
 */
const requests: string[] = [];
const SNAPSHOT_DAY = "2026-12-03";

function rowsFor(table: string): unknown[] {
  switch (table) {
    case "committees":
      return [{ code: "hsju00", chamber: "house", name: "Judiciary Committee", parent_code: null, url: null, type: "Standing", is_current: true, jurisdiction: null }];
    case "committee_congresses":
      return [{ congress: 119, code: "hsju00", chamber: "house", name: "Judiciary Committee", type: "Standing", parent_code: null }];
    case "committee_snapshots":
      return [{ read_on: SNAPSHOT_DAY, read_at: `${SNAPSHOT_DAY}T10:00:00Z` }];
    case "committee_members":
      return [{ committee_code: "hsju00", bioguide_id: "J000289", side: "majority", rank: 1, title: "chair", first_seen: "2026-12-02", last_seen: SNAPSHOT_DAY }];
    case "members":
      return [{ bioguide_id: "J000289", first_name: "Jim", last_name: "Jordan", full_name: "Jim Jordan", is_stub: false, terms: [], party_periods: [] }];
    case "committee_bill_counts":
      return [{ congress: 119, committee_code: "hsju00", bills: 10, referred: 10, hearings: 0, markup: 0, reported: 1, discharged: 0, other_activity: 0, referred_reported: 1, referred_passed_chamber: 0, referred_became_law: 0, latest_activity: "2026-11-01" }];
    case "committee_unstaged_referrals":
      return [{ committee_code: "hsju00", referred_no_stage: 7 }];
    default:
      return [];
  }
}

beforeEach(() => {
  requests.length = 0;
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://api.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "test-key");
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    requests.push(decodeURIComponent(url.pathname + url.search));
    const table = url.pathname.split("/").pop()!;
    const rows = rowsFor(table);
    return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json", "content-range": `0-${Math.max(rows.length - 1, 0)}/${rows.length}` } });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("committee page reads", () => {
  it("puts the snapshot day in the stints request, and reads the referred bills with no stage", async () => {
    const { getCommittee } = await import("../lib/committees");
    const d = await getCommittee("hsju00", 119);
    expect(d && typeof d === "object" && d.state).toBe("ok");
    const stints = requests.filter((r) => r.includes("/committee_members?"));
    expect(stints.length).toBeGreaterThan(0);
    for (const r of stints) expect(r).toContain(`first_seen=lte.${SNAPSHOT_DAY}`);
    if (d && typeof d === "object" && d.state === "ok") {
      expect(d.snapshots.latest).toBe(SNAPSHOT_DAY);
      expect(d.unstaged?.get("hsju00")).toBe(7);
    }
  });

  it("puts the snapshot day in the list's stints request too", async () => {
    const { listCommittees } = await import("../lib/committees");
    await listCommittees(119);
    const stints = requests.filter((r) => r.includes("/committee_members?"));
    expect(stints.length).toBeGreaterThan(0);
    for (const r of stints) expect(r).toContain(`first_seen=lte.${SNAPSHOT_DAY}`);
  });

  it("puts the snapshot day and the member in the member page's stints request", async () => {
    const { getMemberCommittees } = await import("../lib/committees");
    const d = await getMemberCommittees("J000289", 119);
    expect(d?.state).toBe("ok");
    const stints = requests.filter((r) => r.includes("/committee_members?"));
    expect(stints.length).toBeGreaterThan(0);
    for (const r of stints) {
      expect(r).toContain(`first_seen=lte.${SNAPSHOT_DAY}`);
      expect(r).toContain("bioguide_id=eq.J000289");
    }
    if (d?.state === "ok") {
      expect(d.snapshots.latest).toBe(SNAPSHOT_DAY);
      expect(d.stints).toHaveLength(1);
      expect(d.committees.map((c) => c.code)).toEqual(["hsju00"]);
    }
  });
});

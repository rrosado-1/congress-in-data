import { describe, expect, it, vi } from "vitest";
import {
  billEntries,
  committeeEntries,
  memberEntries,
  parseSitemapId,
  robotsFor,
  SITEMAP_URL_LIMIT,
  sitemapEntries,
  sitemapIds,
  sitemapUrl,
  staticEntries,
  STATIC_PATHS,
  voteEntries,
  withinLimit,
  type SitemapReads,
} from "../lib/sitemap";

const BASE = "https://example.test";
const DEC_2026 = new Date("2026-12-02T15:00:00Z");
/** Noon Eastern, January 3, 2027: the 120th Congress has begun. */
const JAN_2027 = new Date("2027-01-03T17:00:00Z");

function fakeReads(overrides: Partial<SitemapReads> = {}): SitemapReads & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    memberIds: async () => (calls.push("members"), ["B000001", "A000002", "A000002", "bad"]),
    committeeCodes: async () => (calls.push("committees"), ["hsju00", "hsju00", "SSEV10", "nope"]),
    votes: async (c) => (calls.push(`votes-${c}`), [{ id: `h-${c}-1-5`, voted_at: "2025-02-01T15:00:00Z" }, { id: "x", voted_at: null }]),
    bills: async (c) => (calls.push(`bills-${c}`), [{ id: `${c}-hr-1`, latest_action_date: "2026-11-30" }, { id: `${c}-s-12`, latest_action_date: null }, { id: "junk", latest_action_date: null }]),
    ...overrides,
  };
}

describe("sitemap files", () => {
  it("has pages, members and committees, then votes and bills for each Congress held", () => {
    expect(sitemapIds(DEC_2026)).toEqual(["pages", "members", "committees", "votes-119", "bills-119"]);
    expect(sitemapIds(JAN_2027)).toEqual(["pages", "members", "committees", "votes-119", "bills-119", "votes-120", "bills-120"]);
  });

  it("parses only today's ids", () => {
    expect(parseSitemapId("pages", DEC_2026)).toEqual({ kind: "pages" });
    expect(parseSitemapId("bills-119", DEC_2026)).toEqual({ kind: "bills", congress: 119 });
    expect(parseSitemapId("votes-120", DEC_2026)).toBeNull();
    expect(parseSitemapId("votes-120", JAN_2027)).toEqual({ kind: "votes", congress: 120 });
    for (const id of ["bills-118", "bills", "members-119", "BILLS-119", "../x", ""]) expect(parseSitemapId(id, JAN_2027)).toBeNull();
  });

  it("builds each file's own address", () => {
    expect(sitemapUrl("bills-119", BASE)).toBe("https://example.test/sitemap/bills-119.xml");
  });
});

describe("sitemap entries", () => {
  it("lists the section pages, with the home page as the bare origin", () => {
    const urls = staticEntries(BASE).map((e) => e.url);
    expect(urls[0]).toBe(BASE);
    expect(urls).toContain("https://example.test/votes");
    expect(urls).toHaveLength(STATIC_PATHS.length);
    expect(staticEntries(BASE).every((e) => e.lastModified === undefined)).toBe(true);
  });

  it("lists each member and committee once, at the address the page doesn't redirect", () => {
    expect(memberEntries(["B000001", "A000002", "A000002", "a000003", ""], BASE)).toEqual([
      { url: "https://example.test/members/A000002" },
      { url: "https://example.test/members/B000001" },
    ]);
    expect(committeeEntries(["hsju00", "HSJU00", "ssev10", "hsju0"], BASE)).toEqual([
      { url: "https://example.test/committees/hsju00" },
      { url: "https://example.test/committees/ssev10" },
    ]);
  });

  it("dates votes by the roll call and bills by the latest action, when there is one", () => {
    expect(voteEntries([{ id: "s-119-1-372", voted_at: "2025-06-30T21:00:00Z" }, { id: "s-119-1-x", voted_at: null }], BASE)).toEqual([
      { url: "https://example.test/votes/s-119-1-372", lastModified: "2025-06-30T21:00:00Z" },
    ]);
    expect(
      billEntries(
        [
          { id: "119-hjres-7", latest_action_date: "2025-03-01" },
          { id: "119-s-12", latest_action_date: null },
          { id: "119-xx-1", latest_action_date: null },
        ],
        BASE,
      ),
    ).toEqual([{ url: "https://example.test/bills/119/hjres/7", lastModified: "2025-03-01" }, { url: "https://example.test/bills/119/s/12" }]);
  });

  it("reads only what the file needs", async () => {
    const reads = fakeReads();
    expect((await sitemapEntries("pages", reads, BASE, DEC_2026)).length).toBe(STATIC_PATHS.length);
    expect(reads.calls).toEqual([]);
    expect((await sitemapEntries("members", reads, BASE, DEC_2026)).map((e) => e.url)).toEqual([
      "https://example.test/members/A000002",
      "https://example.test/members/B000001",
    ]);
    expect((await sitemapEntries("committees", reads, BASE, DEC_2026)).map((e) => e.url)).toEqual([
      "https://example.test/committees/hsju00",
      "https://example.test/committees/ssev10",
    ]);
    expect((await sitemapEntries("bills-119", reads, BASE, DEC_2026)).map((e) => e.url)).toEqual([
      "https://example.test/bills/119/hr/1",
      "https://example.test/bills/119/s/12",
    ]);
    expect((await sitemapEntries("votes-119", reads, BASE, DEC_2026)).map((e) => e.url)).toEqual(["https://example.test/votes/h-119-1-5"]);
    expect(reads.calls).toEqual(["members", "committees", "bills-119", "votes-119"]);
  });

  it("reads nothing for an id that isn't today's", async () => {
    const reads = fakeReads();
    expect(await sitemapEntries("bills-120", reads, BASE, DEC_2026)).toEqual([]);
    expect(await sitemapEntries("bills-118", reads, BASE, JAN_2027)).toEqual([]);
    expect(reads.calls).toEqual([]);
  });

  it("lets a failed read fail the file, so the last good one is kept", async () => {
    const reads = fakeReads({ bills: async () => Promise.reject(new Error("sitemap bills-119: boom")) });
    await expect(sitemapEntries("bills-119", reads, BASE, DEC_2026)).rejects.toThrow("boom");
  });

  it("keeps a file within 50,000 URLs", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const many = Array.from({ length: SITEMAP_URL_LIMIT + 3 }, (_, i) => ({ url: `${BASE}/x/${i}` }));
    expect(withinLimit("bills-119", many)).toHaveLength(SITEMAP_URL_LIMIT);
    expect(error).toHaveBeenCalledOnce();
    const few = many.slice(0, 10);
    expect(withinLimit("bills-119", few)).toBe(few);
    error.mockRestore();
  });

  it("reads nothing when the database isn't configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    try {
      expect(await sitemapEntries("bills-119", undefined, BASE, DEC_2026)).toEqual([]);
      expect(await sitemapEntries("members", undefined, BASE, DEC_2026)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("robots.txt", () => {
  it("allows production, keeps crawlers out of /api/ and lists every sitemap file", () => {
    expect(robotsFor({ VERCEL_ENV: "production", SITE_URL: "https://example.test" }, JAN_2027)).toEqual({
      rules: { userAgent: "*", allow: "/", disallow: "/api/" },
      sitemap: [
        "https://example.test/sitemap/pages.xml",
        "https://example.test/sitemap/members.xml",
        "https://example.test/sitemap/committees.xml",
        "https://example.test/sitemap/votes-119.xml",
        "https://example.test/sitemap/bills-119.xml",
        "https://example.test/sitemap/votes-120.xml",
        "https://example.test/sitemap/bills-120.xml",
      ],
    });
  });

  it("points a deployment without VERCEL_ENV at the production address", () => {
    const r = robotsFor({}, DEC_2026);
    expect(r.sitemap).toContain("https://congress-in-data.vercel.app/sitemap/bills-119.xml");
  });

  it("disallows everything on preview and development deployments", () => {
    for (const VERCEL_ENV of ["preview", "development"]) {
      expect(robotsFor({ VERCEL_ENV, VERCEL_PROJECT_PRODUCTION_URL: "congress-in-data.vercel.app" }, DEC_2026)).toEqual({ rules: { userAgent: "*", disallow: "/" } });
    }
  });
});

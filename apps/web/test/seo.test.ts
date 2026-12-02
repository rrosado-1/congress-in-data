import { describe, expect, it } from "vitest";
import {
  billDescription,
  breadcrumbLd,
  committeeDescription,
  listDescription,
  memberDescription,
  personLd,
  serializeJsonLd,
  voteDescription,
  websiteLd,
} from "@/lib/page-meta";
import { FALLBACK_SITE_URL, indexable, isVariant, OG_IMAGE, pageMetadata, SITE_NAME, siteUrl } from "@/lib/site";
import * as ogImage from "@/app/opengraph-image";

describe("siteUrl", () => {
  it("falls back to the vercel.app address", () => {
    expect(siteUrl({})).toBe(FALLBACK_SITE_URL);
    expect(FALLBACK_SITE_URL).toBe("https://congress-in-data.vercel.app");
  });

  it("prefers SITE_URL, reduced to its origin", () => {
    expect(siteUrl({ SITE_URL: "https://example.org/some/path?x=1", VERCEL_PROJECT_PRODUCTION_URL: "other.vercel.app" })).toBe("https://example.org");
    expect(siteUrl({ SITE_URL: "  https://example.org  " })).toBe("https://example.org");
  });

  it("uses Vercel's production host, which comes without a scheme", () => {
    expect(siteUrl({ VERCEL_PROJECT_PRODUCTION_URL: "congress-in-data.vercel.app" })).toBe("https://congress-in-data.vercel.app");
    expect(siteUrl({ SITE_URL: "", VERCEL_PROJECT_PRODUCTION_URL: "www.example.org" })).toBe("https://www.example.org");
  });

  it("ignores SITE_URL values that aren't a plain https origin", () => {
    expect(siteUrl({ SITE_URL: "http://example.org" })).toBe(FALLBACK_SITE_URL);
    expect(siteUrl({ SITE_URL: "https://user:pw@example.org" })).toBe(FALLBACK_SITE_URL);
    expect(siteUrl({ SITE_URL: "not a url" })).toBe(FALLBACK_SITE_URL);
    expect(siteUrl({ SITE_URL: "javascript:alert(1)" })).toBe(FALLBACK_SITE_URL);
    expect(siteUrl({ SITE_URL: "http://localhost:3000" })).toBe("http://localhost:3000");
  });
});

describe("indexable", () => {
  it("indexes production and builds without VERCEL_ENV", () => {
    expect(indexable({})).toBe(true);
    expect(indexable({ VERCEL_ENV: "production" })).toBe(true);
  });

  it("keeps preview and development deployments out", () => {
    expect(indexable({ VERCEL_ENV: "preview" })).toBe(false);
    expect(indexable({ VERCEL_ENV: "development" })).toBe(false);
  });
});

describe("isVariant", () => {
  it("is any search param at all", () => {
    expect(isVariant(undefined)).toBe(false);
    expect(isVariant({})).toBe(false);
    expect(isVariant({ page: undefined })).toBe(false);
    expect(isVariant({ page: "2" })).toBe(true);
    expect(isVariant({ q: "" })).toBe(true);
    expect(isVariant({ tag: ["a", "b"] })).toBe(true);
  });
});

describe("pageMetadata", () => {
  const prod = { VERCEL_ENV: "production" };

  it("gives a canonical URL, Open Graph and Twitter tags, and no robots tag", () => {
    const m = pageMetadata({ title: "Votes", description: "Every roll call.", path: "/votes", env: prod });
    expect(m.title).toBe("Votes");
    expect(m.description).toBe("Every roll call.");
    expect(m.alternates).toEqual({ canonical: "/votes" });
    expect(m.robots).toBeUndefined();
    expect(m.openGraph).toMatchObject({ type: "website", siteName: SITE_NAME, url: "/votes", title: "Votes", description: "Every roll call." });
    expect(m.twitter).toMatchObject({ card: "summary_large_image", title: "Votes", description: "Every roll call." });
  });

  it("names the site's Open Graph image, which Next.js leaves off pages that set Open Graph fields", () => {
    const m = pageMetadata({ title: "Votes", description: "d", path: "/votes", env: prod });
    expect(m.openGraph?.images).toEqual([OG_IMAGE]);
    expect(m.twitter?.images).toEqual([OG_IMAGE]);
    expect(OG_IMAGE).toMatchObject({ ...ogImage.size, type: ogImage.contentType, alt: ogImage.alt });
  });

  it("leaves the title to the layout when none is given", () => {
    const m = pageMetadata({ description: "Home.", path: "/", env: prod });
    expect("title" in m).toBe(false);
    expect(m.openGraph).toMatchObject({ title: SITE_NAME });
  });

  it("marks a query-string variant noindex, follow, with no canonical", () => {
    const m = pageMetadata({ title: "Bills", description: "d", path: "/bills", query: { page: "3" }, env: prod });
    expect(m.robots).toEqual({ index: false, follow: true });
    expect(m.alternates).toBeUndefined();
  });

  it("keeps the canonical when the query is empty", () => {
    const m = pageMetadata({ title: "Bills", description: "d", path: "/bills", query: {}, env: prod });
    expect(m.robots).toBeUndefined();
    expect(m.alternates).toEqual({ canonical: "/bills" });
  });

  it("marks every page of a preview deployment noindex, nofollow", () => {
    const m = pageMetadata({ title: "Bills", description: "d", path: "/bills", env: { VERCEL_ENV: "preview" } });
    expect(m.robots).toEqual({ index: false, follow: false });
    const v = pageMetadata({ title: "Bills", description: "d", path: "/bills", query: { page: "2" }, env: { VERCEL_ENV: "preview" } });
    expect(v.robots).toEqual({ index: false, follow: false });
  });

  it("trims the description to 160 characters at a word", () => {
    const long = "word ".repeat(60);
    const m = pageMetadata({ title: "T", description: long, path: "/t", env: prod });
    expect((m.description as string).length).toBeLessThanOrEqual(161);
    expect(m.description).toMatch(/word…$/);
    expect(m.openGraph?.description).toBe(m.description);
  });
});

describe("billDescription", () => {
  it("states the label, title, stage and latest action", () => {
    expect(
      billDescription({
        id: "119-hr-30",
        title: "Preventing Violence Against Women by Illegal Aliens Act.",
        status_stage: "passed_one_chamber",
        status_detail: "PASS_OVER:HOUSE",
        status_date: "2025-01-16",
        latest_action_date: "2025-01-17",
        latest_action_text: "Received in the Senate.",
      }),
    ).toBe(
      "H.R. 30: Preventing Violence Against Women by Illegal Aliens Act. Passed the House, Jan 16, 2025. Latest action Jan 17, 2025: Received in the Senate.",
    );
  });

  it("leaves out what isn't on record", () => {
    expect(
      billDescription({ id: "119-s-5", title: null, status_stage: null, status_detail: null, status_date: null, latest_action_date: null, latest_action_text: null }),
    ).toBe("S. 5.");
  });
});

describe("voteDescription", () => {
  const base = {
    chamber: "house" as const,
    roll_number: 23,
    voted_at: "2025-01-16T16:00:00Z",
    question: "On Passage",
    title: null,
    result: "Passed",
    bill_id: "119-hr-30",
    official_totals: { yea: 266, nay: 158, present: 0, not_voting: 8 },
  };

  it("states the chamber, roll call, date, question, result and tally", () => {
    expect(voteDescription(base)).toBe("House roll call 23, Jan 16, 2025: On Passage, H.R. 30. Result: Passed, 266–158.");
  });

  it("gives no yea–nay tally for an election", () => {
    const v = { ...base, question: "Election of the Speaker", bill_id: null, title: "Election of the Speaker", result: "Johnson", official_totals: { yea: 0, nay: 0, present: 0, not_voting: 2, candidates: [] } };
    expect(voteDescription(v)).toBe("House roll call 23, Jan 16, 2025: Election of the Speaker. Result: Johnson.");
  });

  it("doesn't double a title's closing period", () => {
    expect(voteDescription({ ...base, title: "To amend title 18." })).toBe("House roll call 23, Jan 16, 2025: On Passage, To amend title 18. Result: Passed, 266–158.");
  });

  it("drops the result when there's none", () => {
    expect(voteDescription({ ...base, chamber: "senate", result: null, official_totals: null })).toBe("Senate roll call 23, Jan 16, 2025: On Passage, H.R. 30.");
  });
});

describe("memberDescription", () => {
  const term = { chamber: "house", state: "MD", district: 8, party: "Democrat", caucus: "Democrat", start_date: "2025-01-03", end_date: "2027-01-03" };

  it("states the party, seat and what the page holds", () => {
    expect(memberDescription({ full_name: "Jamie Raskin", terms: [term] }, "2025-06-01")).toBe(
      "Jamie Raskin: Democrat, Representative for Maryland, district 8. Roll call votes, party statistics, committee seats and sponsored bills.",
    );
  });

  it("uses the newest term, names an independent's caucus and says when a term ended", () => {
    const old = { ...term, chamber: "house", district: 0, state: "VT", party: "Independent", caucus: "Democrat", start_date: "1991-01-03", end_date: "2007-01-03" };
    const senate = { ...old, chamber: "senate", district: null, start_date: "2019-01-03", end_date: "2025-01-03" };
    expect(memberDescription({ full_name: "Bernard Sanders", terms: [old, senate] }, "2025-06-01")).toBe(
      "Bernard Sanders: Independent, caucusing with the Democrats, Senator for Vermont (term ended Jan 3, 2025). Roll call votes, party statistics, committee seats and sponsored bills.",
    );
  });

  it("says at large for a single-district state", () => {
    expect(memberDescription({ full_name: "A B", terms: [{ ...term, state: "WY", district: 0, party: "Republican", caucus: "Republican" }] }, "2025-06-01")).toContain(
      "Republican, Representative for Wyoming, at large.",
    );
  });

  it("takes the party from a dated party period, as the page heading does, so a switch mid-term shows", () => {
    const switched = {
      full_name: "A B",
      terms: [{ ...term, chamber: "senate", state: "AZ", district: null, start_date: "2019-01-03", end_date: "2025-01-03" }],
      party_periods: [
        { start_date: "2019-01-03", end_date: "2022-12-08", party: "Democrat", caucus: null },
        { start_date: "2022-12-09", end_date: "2025-01-03", party: "Independent", caucus: "Democrat" },
      ],
    };
    expect(memberDescription(switched, "2023-06-01")).toContain("A B: Independent, caucusing with the Democrats, Senator for Arizona.");
    expect(memberDescription(switched, "2022-06-01")).toContain("A B: Democrat, Senator for Arizona.");
    // After the term, the party on its last day.
    expect(memberDescription(switched, "2026-01-01")).toContain("A B: Independent, caucusing with the Democrats, Senator for Arizona (term ended Jan 3, 2025).");
  });

  it("copes with a member with no terms", () => {
    expect(memberDescription({ full_name: "A B", terms: [] }, "2025-06-01")).toBe("A B: roll call votes and sponsored bills.");
  });
});

describe("committeeDescription", () => {
  it("states the chamber, kind, Congress, leaders and size", () => {
    expect(
      committeeDescription({
        name: "Committee on the Judiciary",
        chamber: "house",
        subcommittee: false,
        congress: 119,
        chair: { label: "Chair", name: "Jim Jordan" },
        ranking: { label: "Ranking Member", name: "Jamie Raskin" },
        members: 45,
        referred: 1234,
      }),
    ).toBe("Committee on the Judiciary: House committee, 119th Congress. Chair: Jim Jordan; Ranking Member: Jamie Raskin. 45 members. 1,234 bills referred to it.");
  });

  it("says only what's known: no roster, no counts, no bills", () => {
    const bare = { name: "X", chamber: "joint" as const, subcommittee: true, congress: 118, chair: null, ranking: null, members: 0, referred: null };
    expect(committeeDescription(bare)).toBe("X: Joint subcommittee, 118th Congress.");
    expect(committeeDescription({ ...bare, referred: 0 })).toBe("X: Joint subcommittee, 118th Congress.");
    expect(committeeDescription({ ...bare, members: 1, referred: 1 })).toBe("X: Joint subcommittee, 118th Congress. 1 member. 1 bill referred to it.");
  });
});

describe("listDescription", () => {
  it("names the Congress and fits a search snippet", () => {
    for (const page of ["votes", "bills", "members", "parties", "committees"] as const) {
      const d = listDescription(page, 119);
      expect(d).toContain("119th Congress");
      expect(d.length).toBeLessThanOrEqual(160);
    }
  });
});

describe("structured data", () => {
  const site = "https://congress-in-data.vercel.app";

  it("describes the site", () => {
    expect(websiteLd(site)).toMatchObject({ "@context": "https://schema.org", "@type": "WebSite", name: SITE_NAME, url: `${site}/` });
  });

  it("numbers a breadcrumb trail with absolute URLs", () => {
    expect(
      breadcrumbLd(site, [
        { name: "Home", path: "/" },
        { name: "Votes", path: "/votes" },
        { name: "House roll call 23", path: "/votes/h-119-1-23" },
      ]),
    ).toEqual({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: `${site}/` },
        { "@type": "ListItem", position: 2, name: "Votes", item: `${site}/votes` },
        { "@type": "ListItem", position: 3, name: "House roll call 23", item: `${site}/votes/h-119-1-23` },
      ],
    });
  });

  it("names a member and links the Biographical Directory, with no title or party", () => {
    const p = personLd(site, { bioguide_id: "R000606", full_name: "Jamie Raskin" });
    expect(p).toEqual({
      "@context": "https://schema.org",
      "@type": "Person",
      name: "Jamie Raskin",
      url: `${site}/members/R000606`,
      identifier: "R000606",
      sameAs: ["https://bioguide.congress.gov/search/bio/R000606"],
    });
  });

  it("serializes so no text can close the script tag", () => {
    const out = serializeJsonLd({ name: "</script><script>alert(1)</script>", note: "a b c" });
    expect(out).not.toContain("<");
    expect(out).not.toContain(" ");
    expect(out).not.toContain(" ");
    expect(JSON.parse(out)).toEqual({ name: "</script><script>alert(1)</script>", note: "a b c" });
  });
});

/**
 * The sitemap's files and their entries (app/sitemap.ts serves them at /sitemap/{id}.xml, and
 * app/robots.ts lists them).
 *
 * Files:
 * - `pages`: the home page and the section pages;
 * - `members`: every member with a term in a Congress the site holds;
 * - `committees`: every committee or subcommittee listed in one;
 * - `votes-{congress}` and `bills-{congress}`: one of each per Congress held.
 * Members and committee pages have one address across Congresses (another Congress is a
 * `?congress=` variant, which is noindex), so they get one file each, not one per Congress.
 *
 * The reads go through getSupabase's cached fetch, under the tags the sync already revalidates
 * ("members", "committees", "votes", "bills"), with its hourly fallback. They select only ids and
 * dates.
 */
import type { MetadataRoute } from "next";
import { billPath } from "./bill-view";
import { parseCommitteeCode } from "./committee-code";
import { COMMITTEES_TAG } from "./committee-view";
import { congressChoices, FIRST_CONGRESS } from "./congress";
import { congressSpan } from "./member-stats";
import { READ_PAGE_SIZE, readAll, type Page } from "./members";
import { indexable, siteUrl } from "./site";
import { getSupabase } from "./supabase";

/** URLs a sitemap file may hold (sitemaps.org's limit, which Google follows). */
export const SITEMAP_URL_LIMIT = 50_000;
/** Pages a read may take: enough to pass the limit, so a file that would exceed it is caught. */
const MAX_READ_PAGES = Math.ceil(SITEMAP_URL_LIMIT / READ_PAGE_SIZE) + 1;

/** The pages with no id in their address. Each is indexable without a query string. */
export const STATIC_PATHS = ["/", "/votes", "/bills", "/bills/topics", "/members", "/committees", "/parties", "/methodology", "/data"] as const;

export type SitemapFile = { kind: "pages" } | { kind: "members" } | { kind: "committees" } | { kind: "votes" | "bills"; congress: number };

/**
 * The files, in the order robots.txt lists them: pages, members, committees, then votes and bills
 * for each Congress held, oldest first. Worked out from the date, so a new Congress adds its two
 * files on January 3 without a deploy (empty until the sync stores its first rows).
 */
export function sitemapIds(now: Date = new Date()): string[] {
  const congresses = [...congressChoices(now)].sort((a, b) => a - b);
  return ["pages", "members", "committees", ...congresses.flatMap((c) => [`votes-${c}`, `bills-${c}`])];
}

/** A file id, if it's one of today's; anything else is null (the route answers 404). */
export function parseSitemapId(id: string, now: Date = new Date()): SitemapFile | null {
  if (!sitemapIds(now).includes(id)) return null;
  if (id === "pages" || id === "members" || id === "committees") return { kind: id };
  const m = /^(votes|bills)-(\d{1,3})$/.exec(id);
  return m ? { kind: m[1] as "votes" | "bills", congress: Number(m[2]) } : null;
}

/** A file's own address, for robots.txt. */
export function sitemapUrl(id: string, base: string = siteUrl()): string {
  return `${base}/sitemap/${id}.xml`;
}

type Env = Record<string, string | undefined>;

/**
 * robots.txt. Production allows everything but /api/ and lists every sitemap file (Next.js makes
 * no sitemap index for split sitemaps, so each is listed). Preview and development deployments
 * disallow everything, matching their noindex (site.ts, indexable).
 */
export function robotsFor(env: Env = process.env, now: Date = new Date()): MetadataRoute.Robots {
  if (!indexable(env)) return { rules: { userAgent: "*", disallow: "/" } };
  const base = siteUrl(env);
  return {
    rules: { userAgent: "*", allow: "/", disallow: "/api/" },
    sitemap: sitemapIds(now).map((id) => sitemapUrl(id, base)),
  };
}

const BIOGUIDE = /^[A-Z]\d{6}$/;
const VOTE_ID = /^[hs]-\d{1,3}-\d-\d{1,4}$/;

export function staticEntries(base: string): MetadataRoute.Sitemap {
  return STATIC_PATHS.map((path) => ({ url: path === "/" ? base : `${base}${path}` }));
}

/**
 * Member pages. No lastModified: members.updated_at is rewritten for every row on every nightly
 * load, so it would claim every page changed every night.
 */
export function memberEntries(ids: readonly string[], base: string): MetadataRoute.Sitemap {
  return [...new Set(ids)].filter((id) => BIOGUIDE.test(id)).sort().map((id) => ({ url: `${base}/members/${id}` }));
}

/** Committee pages, by their lower-case code (the address the page doesn't redirect). No lastModified, as for members. */
export function committeeEntries(codes: readonly string[], base: string): MetadataRoute.Sitemap {
  const canonical = new Set<string>();
  for (const raw of codes) {
    const parsed = parseCommitteeCode(raw);
    if (parsed) canonical.add(parsed.code);
  }
  return [...canonical].sort().map((code) => ({ url: `${base}/committees/${code}` }));
}

export interface VoteRef {
  id: string;
  voted_at: string | null;
}

/** Vote pages, dated by the roll call. */
export function voteEntries(rows: readonly VoteRef[], base: string): MetadataRoute.Sitemap {
  return rows
    .filter((r) => VOTE_ID.test(r.id))
    .map((r) => ({ url: `${base}/votes/${r.id}`, ...(r.voted_at ? { lastModified: r.voted_at } : {}) }));
}

export interface BillRef {
  id: string;
  latest_action_date: string | null;
}

/** Bill pages, dated by the latest action (left off for the few bills with none). */
export function billEntries(rows: readonly BillRef[], base: string): MetadataRoute.Sitemap {
  const out: MetadataRoute.Sitemap = [];
  for (const r of rows) {
    const path = billPath(r.id);
    if (path) out.push({ url: `${base}${path}`, ...(r.latest_action_date ? { lastModified: r.latest_action_date } : {}) });
  }
  return out;
}

/**
 * A file's entries, cut to the 50,000-URL limit. No file comes near it (the largest, a Congress's
 * bills, runs to about 20,000), so the cut only logs; it never applies in practice.
 */
export function withinLimit(id: string, entries: MetadataRoute.Sitemap): MetadataRoute.Sitemap {
  if (entries.length <= SITEMAP_URL_LIMIT) return entries;
  console.error(`sitemap ${id}: ${entries.length} URLs, cut to ${SITEMAP_URL_LIMIT}`);
  return entries.slice(0, SITEMAP_URL_LIMIT);
}

/** The reads one file needs. Each returns [] when the database isn't configured (a local build). */
export interface SitemapReads {
  memberIds(): Promise<string[]>;
  committeeCodes(): Promise<string[]>;
  votes(congress: number): Promise<VoteRef[]>;
  bills(congress: number): Promise<BillRef[]>;
}

/** One file's entries. An unknown id gives []; the route has already answered 404 for it. */
export async function sitemapEntries(id: string, reads: SitemapReads = supabaseReads, base: string = siteUrl(), now: Date = new Date()): Promise<MetadataRoute.Sitemap> {
  const file = parseSitemapId(id, now);
  if (!file) return [];
  switch (file.kind) {
    case "pages":
      return staticEntries(base);
    case "members":
      return withinLimit(id, memberEntries(await reads.memberIds(), base));
    case "committees":
      return withinLimit(id, committeeEntries(await reads.committeeCodes(), base));
    case "votes":
      return withinLimit(id, voteEntries(await reads.votes(file.congress), base));
    case "bills":
      return withinLimit(id, billEntries(await reads.bills(file.congress), base));
  }
}

async function all<T>(label: string, page: (from: number, to: number) => Page<T>): Promise<T[]> {
  const r = await readAll(page, MAX_READ_PAGES);
  if (r.error) throw new Error(`sitemap ${label}: ${r.error.message}`);
  if (r.capped) console.error(`sitemap ${label}: stopped after ${MAX_READ_PAGES} pages`);
  return r.data;
}

/** The reads, through the cached client. A failed read throws, so a regeneration keeps the last good file. */
export const supabaseReads: SitemapReads = {
  async memberIds() {
    const db = getSupabase(["members"]);
    if (!db) return [];
    const { start } = congressSpan(FIRST_CONGRESS);
    const rows = await all<{ bioguide_id: string }>("members", (from, to) =>
      db
        .from("members")
        .select("bioguide_id, terms!inner(end_date)", { count: "exact" })
        .or(`end_date.is.null,end_date.gt.${start}`, { referencedTable: "terms" })
        .order("bioguide_id")
        .range(from, to) as unknown as Page<{ bioguide_id: string }>,
    );
    return rows.map((r) => r.bioguide_id);
  },
  async committeeCodes() {
    const db = getSupabase([COMMITTEES_TAG]);
    if (!db) return [];
    const rows = await all<{ code: string }>("committees", (from, to) =>
      db
        .from("committee_congresses")
        .select("code", { count: "exact" })
        .gte("congress", FIRST_CONGRESS)
        .order("code")
        .order("congress")
        .range(from, to) as unknown as Page<{ code: string }>,
    );
    return rows.map((r) => r.code);
  },
  async votes(congress) {
    const db = getSupabase(["votes"]);
    if (!db) return [];
    return all<VoteRef>(`votes-${congress}`, (from, to) =>
      db.from("votes").select("id, voted_at", { count: "exact" }).eq("congress", congress).order("id").range(from, to) as unknown as Page<VoteRef>,
    );
  },
  async bills(congress) {
    const db = getSupabase(["bills"]);
    if (!db) return [];
    return all<BillRef>(`bills-${congress}`, (from, to) =>
      db.from("bills").select("id, latest_action_date", { count: "exact" }).eq("congress", congress).order("id").range(from, to) as unknown as Page<BillRef>,
    );
  },
};

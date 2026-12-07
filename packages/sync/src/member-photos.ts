/**
 * Member photos (Dec 7, 2026): the nightly step that fills members.depiction_url and
 * members.depiction_credit from Congress.gov.
 *
 * Congress.gov's /member/congress/{congress} lists everyone who served in a Congress, 250 a page
 * (about 3 requests for the 119th's 556), each with depiction.imageUrl (a photo on www.congress.gov,
 * about 10 KB at 200 pixels wide) and depiction.attribution (who the photo is from, "Image
 * courtesy of the Member", "Official U.S. Senate Photo", sometimes with HTML in it). On Dec 7, 2026
 * every one of the 556 had a photo; 5 had no credit.
 *
 * The site shows the photo from Congress.gov's address, so nothing but the link and the credit is
 * stored (the free plan's 500 MB stays for the data). Only links on www.congress.gov under
 * /img/member/ are kept, and the credit is kept as plain text, never as HTML.
 *
 * A member the list doesn't name keeps what's stored (a former member, or a new Congress whose
 * list isn't up yet in January); a listed member without a photo keeps a stored one too, so a gap
 * in one night's answer can't take photos off the site. Like the committees step, a failure never
 * fails the run: nothing is written, the error goes in summary.member_photos.error (the health
 * check reports it), and the next night tries again. Only a clean stop (budget, time) is passed on.
 */
import { RunStoppedError } from "./budget.js";
import { CongressGovHttpError, createBillApi, type BillApi } from "./bills/api.js";
import { MAX_PAGE_SIZE } from "./congress-gov/client.js";
import type { Sql } from "./db.js";
import type { JobContext } from "./jobs/context.js";
import { log } from "./log.js";
import { currentCongress } from "./normalize.js";

/** Pages of one Congress's member list; at 250 a page the 119th needs three. */
export const MAX_MEMBER_PAGES = 6;
/** A credit longer than this is cut (the longest on Dec 7, 2026 was under 100 characters as text). */
export const MAX_CREDIT_LENGTH = 200;
/** The site's cache tag for pages that read members. */
export const MEMBERS_TAG = "members";

const BIOGUIDE = /^[A-Z]\d{6}$/;

export interface MemberPhoto {
  bioguideId: string;
  url: string;
  credit: string | null;
}

export interface MemberPhotoList {
  photos: MemberPhoto[];
  /** Distinct members listed. */
  listed: number;
  /** Listed members whose entry had no usable photo link. */
  withoutPhoto: number;
  /** pagination.count on the last page read; null when absent. */
  count: number | null;
  pages: number;
}

/**
 * A Congress.gov photo link, or null for anything else: only https on www.congress.gov (or
 * congress.gov) under /img/member/, with no user, port, query or fragment kept.
 */
export function photoUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.hostname !== "www.congress.gov" && url.hostname !== "congress.gov") return null;
  if (!/^\/img\/member\/[A-Za-z0-9._-]+\.(jpe?g|png|gif|webp)$/i.test(url.pathname)) return null;
  return `https://${url.hostname}${url.pathname}`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Congress.gov's attribution as plain text: tags removed, entities decoded, spaces collapsed. */
export function photoCredit(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name[0] === "#") {
        const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) && code > 31 && code < 0x110000 ? String.fromCodePoint(code) : " ";
      }
      return ENTITIES[name.toLowerCase()] ?? whole;
    })
    // Anything a decoded entity could have turned back into markup goes too.
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > MAX_CREDIT_LENGTH ? `${text.slice(0, MAX_CREDIT_LENGTH - 1).trimEnd()}…` : text;
}

/** The entries of one page of /member/congress/{congress}. */
export function parseMemberPage(body: unknown): { entries: { bioguideId: string; photo: MemberPhoto | null }[]; count: number | null } {
  const doc = (body && typeof body === "object" ? body : {}) as { members?: unknown; pagination?: { count?: unknown } };
  const raw = Array.isArray(doc.members) ? doc.members : [];
  const entries: { bioguideId: string; photo: MemberPhoto | null }[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const m = item as { bioguideId?: unknown; depiction?: { imageUrl?: unknown; attribution?: unknown } | null };
    if (typeof m.bioguideId !== "string" || !BIOGUIDE.test(m.bioguideId)) continue;
    const url = photoUrl(m.depiction?.imageUrl);
    entries.push({ bioguideId: m.bioguideId, photo: url ? { bioguideId: m.bioguideId, url, credit: photoCredit(m.depiction?.attribution) } : null });
  }
  const count = typeof doc.pagination?.count === "number" ? doc.pagination.count : null;
  return { entries, count };
}

/**
 * Every page of a Congress's member list, or null when Congress.gov doesn't list the Congress
 * (404 on the first page: a new Congress in January). Pages by offset until a page is empty or adds
 * no member it hadn't listed, as the committee lists do (Congress.gov's count and next can be off).
 */
export async function readMemberPhotos(api: BillApi, congress: number): Promise<MemberPhotoList | null> {
  const seen = new Map<string, MemberPhoto | null>();
  let count: number | null = null;
  let offset = 0;
  let pages = 0;
  for (;;) {
    if (pages >= MAX_MEMBER_PAGES) throw new Error(`/member/congress/${congress} still had new members after ${MAX_MEMBER_PAGES} pages`);
    let body;
    try {
      body = await api.get(`/member/congress/${congress}`, { limit: MAX_PAGE_SIZE, offset });
    } catch (error) {
      if (error instanceof CongressGovHttpError && error.status === 404 && offset === 0) return null;
      throw error;
    }
    pages++;
    const page = parseMemberPage(body);
    count = page.count ?? count;
    let fresh = 0;
    for (const e of page.entries) {
      if (!seen.has(e.bioguideId)) fresh++;
      // A later entry with a photo wins over an earlier one without.
      if (!seen.get(e.bioguideId)) seen.set(e.bioguideId, e.photo);
    }
    const rawCount = Array.isArray((body as { members?: unknown[] } | null)?.members) ? (body as { members: unknown[] }).members.length : 0;
    offset += rawCount;
    if (rawCount === 0 || fresh === 0) break;
  }
  const photos = [...seen.values()].filter((p): p is MemberPhoto => p !== null);
  return { photos, listed: seen.size, withoutPhoto: seen.size - photos.length, count, pages };
}

/**
 * Writes the photos of members already stored, changing only rows whose link or credit differs.
 * updated_at is left alone: it dates the member load (a stub's stays at the epoch so it doesn't count
 * as a member refresh, see jobs/votes.ts).
 * Returns the IDs changed; listed members not stored yet are counted by the caller.
 */
export async function storeMemberPhotos(sql: Sql, photos: readonly MemberPhoto[]): Promise<{ changed: string[]; matched: number }> {
  if (photos.length === 0) return { changed: [], matched: 0 };
  const ids = photos.map((p) => p.bioguideId);
  const urls = photos.map((p) => p.url);
  const credits = photos.map((p) => p.credit);
  const matchedRows = await sql<{ n: number }[]>`select count(*)::int as n from members where bioguide_id = any(${ids})`;
  const rows = await sql<{ bioguide_id: string }[]>`
    update members m
       set depiction_url = v.url, depiction_credit = v.credit
      from unnest(${ids}::text[], ${urls}::text[], ${credits}::text[]) as v(bioguide_id, url, credit)
     where m.bioguide_id = v.bioguide_id
       and (m.depiction_url is distinct from v.url or m.depiction_credit is distinct from v.credit)
    returning m.bioguide_id`;
  return { changed: rows.map((r) => r.bioguide_id).sort(), matched: matchedRows[0]?.n ?? 0 };
}

/**
 * The nightly step: reads the current Congress's list and stores the photos. Never throws but a
 * clean stop; what it did goes in ctx.summary.member_photos.
 */
export async function runMemberPhotos(ctx: JobContext, api: BillApi = createBillApi(ctx)): Promise<void> {
  const congress = currentCongress(ctx.now()).congress;
  try {
    const list = await readMemberPhotos(api, congress);
    if (list === null) {
      ctx.summary.member_photos = { congress, notListed: true };
      log("info", "Congress.gov doesn't list this Congress's members yet; stored photos kept", { congress });
      return;
    }
    const { changed, matched } = await storeMemberPhotos(ctx.sql, list.photos);
    if (changed.length > 0) ctx.changedTags.add(MEMBERS_TAG);
    const summary = {
      congress,
      listed: list.listed,
      withPhoto: list.photos.length,
      withoutPhoto: list.withoutPhoto,
      withoutCredit: list.photos.filter((p) => p.credit === null).length,
      notStored: list.photos.length - matched,
      changed: changed.length,
      pages: list.pages,
      count: list.count,
    };
    ctx.summary.member_photos = summary;
    log("info", "member photos stored", summary);
  } catch (error) {
    if (error instanceof RunStoppedError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    ctx.summary.member_photos = { congress, error: message };
    log("warn", "member photos failed; stored photos kept", { error: message });
  }
}

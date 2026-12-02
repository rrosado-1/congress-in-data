import type { MetadataRoute } from "next";
import { sitemapEntries, sitemapIds } from "@/lib/sitemap";

/**
 * The sitemap, split into files served at /sitemap/{id}.xml (lib/sitemap.ts says which), all
 * listed in robots.txt.
 *
 * Rendered on request, never at build time, so a deploy doesn't depend on the database answering
 * (a paused or unreachable project would otherwise block shipping any fix). The reads still go
 * through the pages' tagged fetch cache (force-cache), so a request re-reads the database only
 * after the sync revalidates a tag its reads use, or after the reads' one-hour fallback. A read
 * that fails at request time answers with an error, and crawlers retry.
 */
export const dynamic = "force-dynamic";

export async function generateSitemaps() {
  return sitemapIds().map((id) => ({ id }));
}

export default async function sitemap({ id }: { id: Promise<string> }): Promise<MetadataRoute.Sitemap> {
  return sitemapEntries(await id);
}

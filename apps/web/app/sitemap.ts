import type { MetadataRoute } from "next";
import { sitemapEntries, sitemapIds } from "@/lib/sitemap";

/**
 * The sitemap, split into files served at /sitemap/{id}.xml (lib/sitemap.ts says which), all
 * listed in robots.txt. Cached like the pages: rebuilt after the sync revalidates a tag its reads
 * use, else after an hour (the reads' own fallback, REVALIDATE_SECONDS; segment config must be a
 * literal).
 */
export const revalidate = 3600;

export async function generateSitemaps() {
  return sitemapIds().map((id) => ({ id }));
}

export default async function sitemap({ id }: { id: Promise<string> }): Promise<MetadataRoute.Sitemap> {
  return sitemapEntries(await id);
}

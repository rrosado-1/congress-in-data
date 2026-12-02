import type { MetadataRoute } from "next";
import { robotsFor } from "@/lib/sitemap";

/**
 * robots.txt (lib/sitemap.ts, robotsFor). Rebuilt hourly so a new Congress's sitemap files are
 * listed without a deploy.
 */
export const revalidate = 3600;

export default function robots(): MetadataRoute.Robots {
  return robotsFor();
}

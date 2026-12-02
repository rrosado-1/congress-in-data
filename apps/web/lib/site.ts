import type { Metadata } from "next";
import { shortTitle } from "./bill-view";

export const SITE_NAME = "congress-in-data";
export const SITE_DESCRIPTION = "What the US House and Senate do: every roll call, every bill, and how each party and member votes.";
/** The production address while the project has no custom domain. */
export const FALLBACK_SITE_URL = "https://congress-in-data.vercel.app";

/**
 * The image app/opengraph-image.tsx makes. Next.js adds it to a page only when the page sets no
 * Open Graph fields of its own, and pageMetadata sets them, so it names the image too. The values
 * match the file's exports (a test checks).
 */
export const OG_IMAGE = {
  url: "/opengraph-image",
  width: 1200,
  height: 630,
  type: "image/png",
  alt: "congress-in-data: roll calls, bills, members and committees of the US House and Senate",
};

type Env = Record<string, string | undefined>;

/**
 * The site's own address, for canonical URLs, Open Graph URLs and structured data: SITE_URL when
 * set (say, after a custom domain is added), else Vercel's VERCEL_PROJECT_PRODUCTION_URL (the
 * shortest production custom domain, or the vercel.app domain when there's none; set on preview
 * deployments too, without a scheme), else the vercel.app address. Previews therefore point at
 * production, never at themselves.
 */
export function siteUrl(env: Env = process.env): string {
  const explicit = origin(env.SITE_URL);
  if (explicit) return explicit;
  const host = (env.VERCEL_PROJECT_PRODUCTION_URL ?? "").trim();
  const vercel = host ? origin(`https://${host}`) : null;
  return vercel ?? FALLBACK_SITE_URL;
}

function origin(raw: string | undefined): string | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Whether search engines may index this deployment. Vercel sets VERCEL_ENV to production, preview
 * or development; preview and development deployments are kept out. When it isn't set (local
 * builds, or the project not exposing system variables) nothing changes from before.
 */
export function indexable(env: Env = process.env): boolean {
  const vercelEnv = (env.VERCEL_ENV ?? "").trim();
  return vercelEnv === "" || vercelEnv === "production";
}

/** A query string on a list or page: a filtered, sorted, searched or later page of something. */
export function isVariant(query: Record<string, string | string[] | undefined> | undefined): boolean {
  return !!query && Object.values(query).some((v) => v !== undefined);
}

export interface PageMeta {
  title?: string;
  description: string;
  /** The page's path, without a query string: its canonical URL. */
  path: string;
  /** The search params the page was rendered with. Any at all makes it a variant: noindex, follow, no canonical. */
  query?: Record<string, string | string[] | undefined>;
  env?: Env;
}

/**
 * Title, description, canonical URL, Open Graph and Twitter tags and robots for one page. Relative
 * URLs resolve against the layout's metadataBase.
 */
export function pageMetadata({ title, description, path, query, env = process.env }: PageMeta): Metadata {
  const variant = isVariant(query);
  const desc = shortTitle(description, 160);
  const robots = !indexable(env) ? { index: false, follow: false } : variant ? { index: false, follow: true } : undefined;
  return {
    ...(title !== undefined ? { title } : {}),
    description: desc,
    ...(variant ? {} : { alternates: { canonical: path } }),
    openGraph: {
      type: "website",
      siteName: SITE_NAME,
      locale: "en_US",
      url: path,
      title: title ?? SITE_NAME,
      description: desc,
      images: [OG_IMAGE],
    },
    twitter: { card: "summary_large_image", title: title ?? SITE_NAME, description: desc, images: [OG_IMAGE] },
    ...(robots ? { robots } : {}),
  };
}

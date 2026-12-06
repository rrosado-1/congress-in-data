import type { Metadata } from "next";
import { Inter, Libre_Caslon_Text } from "next/font/google";
import Link from "next/link";
import { Nav } from "@/components/Nav";
import { ReportForm } from "@/components/ReportForm";
import { StaleBanner } from "@/components/StaleBanner";
import { ThemeToggle } from "@/components/ThemeToggle";
import { THEME_BOOT_SCRIPT } from "@/lib/theme";
import { staleAfterHours } from "@/lib/sync-status";
import { lastSynced } from "@/lib/votes";
import { indexable, OG_IMAGE, SITE_DESCRIPTION, SITE_NAME, siteUrl } from "@/lib/site";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-sans", display: "swap" });
const caslon = Libre_Caslon_Text({ subsets: ["latin"], weight: ["400", "700"], variable: "--font-serif", display: "swap" });

export const metadata: Metadata = {
  // Absolute URLs (canonical, Open Graph, the shared image) resolve against the production address,
  // on preview deployments too. See lib/site.ts.
  metadataBase: new URL(siteUrl()),
  title: { default: SITE_NAME, template: `%s | ${SITE_NAME}` },
  description: SITE_DESCRIPTION,
  // The image too: a page whose metadata sets only a title (a "not ready" or fallback state)
  // inherits these, and Next.js leaves the file-based image off once any Open Graph field is set.
  openGraph: { type: "website", siteName: SITE_NAME, locale: "en_US", title: SITE_NAME, description: SITE_DESCRIPTION, images: [OG_IMAGE] },
  twitter: { card: "summary_large_image", images: [OG_IMAGE] },
  // Preview and development deployments stay out of search results; production is unchanged.
  ...(indexable() ? {} : { robots: { index: false, follow: false } }),
};

function Mark() {
  return (
    <svg viewBox="0 0 22 22" aria-hidden="true">
      <g fill="var(--teal)">
        <circle cx="4" cy="4" r="2.6" />
        <circle cx="11" cy="4" r="2.6" />
        <circle cx="18" cy="4" r="2.6" />
        <circle cx="4" cy="11" r="2.6" />
        <circle cx="11" cy="11" r="2.6" />
        <circle cx="4" cy="18" r="2.6" />
      </g>
      <g fill="none" stroke="var(--teal)" strokeWidth="1.6">
        <circle cx="18" cy="11" r="2" />
        <circle cx="11" cy="18" r="2" />
        <circle cx="18" cy="18" r="2" />
      </g>
    </svg>
  );
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The same time as the pages' "updated" stamps, cached under the sync-status tag.
  const synced = await lastSynced();
  return (
    // suppressHydrationWarning: the boot script may set data-theme on <html> before React hydrates.
    <html lang="en" className={`${inter.variable} ${caslon.variable}`} suppressHydrationWarning>
      <head>
        {/* A saved light or dark choice, applied before the first paint. See lib/theme.ts. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body>
        <header className="top">
          <div className="wrap bar">
            <Link className="brand" href="/">
              <Mark />
              congress-in-data
            </Link>
            <Nav />
            <ThemeToggle />
          </div>
        </header>
        {synced && <StaleBanner at={synced} hours={staleAfterHours()} />}
        <main className="wrap">{children}</main>
        <footer>
          <div className="wrap">
            <div className="links">
              <Link href="/methodology">Methodology and definitions</Link>
              <Link href="/data">Data and sources</Link>
            </div>
            <div>
              * Independents are counted with the party they caucus with and marked I*. An independent with no caucus on record is
              shown as their own group.
            </div>
            <div style={{ marginTop: 6 }}>
              Votes from the House Clerk and Senate.gov; members and committee rosters from congress-legislators; bills and
              committee names from Congress.gov. <Link href="/data#credits">Sources and credits</Link>
            </div>
            <ReportForm />
          </div>
        </footer>
      </body>
    </html>
  );
}

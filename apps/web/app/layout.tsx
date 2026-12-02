import type { Metadata } from "next";
import { Inter, Libre_Caslon_Text } from "next/font/google";
import Link from "next/link";
import { Nav } from "@/components/Nav";
import { ReportForm } from "@/components/ReportForm";
import { StaleBanner } from "@/components/StaleBanner";
import { stampTime } from "@/lib/format";
import { staleAfterHours } from "@/lib/sync-status";
import { lastSynced } from "@/lib/votes";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-sans", display: "swap" });
const caslon = Libre_Caslon_Text({ subsets: ["latin"], weight: ["400", "700"], variable: "--font-serif", display: "swap" });

export const metadata: Metadata = {
  title: { default: "congress-in-data", template: "%s | congress-in-data" },
  description: "What the US House and Senate do: every roll call, every bill, and how each party and member votes.",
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
    <html lang="en" className={`${inter.variable} ${caslon.variable}`}>
      <body>
        <header className="top">
          <div className="wrap bar">
            <Link className="brand" href="/">
              <Mark />
              congress-in-data
            </Link>
            <Nav />
          </div>
        </header>
        {synced && <StaleBanner at={synced} when={stampTime(synced)} hours={staleAfterHours()} />}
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
              Votes from the House Clerk and Senate.gov; members from congress-legislators; bills and committees from Congress.gov.
            </div>
            <ReportForm />
          </div>
        </footer>
      </body>
    </html>
  );
}

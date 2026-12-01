import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "congress-in-data", template: "%s | congress-in-data" },
  description: "What the US House and Senate do: every roll call, every bill, and how each party and member votes.",
};

const nav = [
  ["/", "Activity"],
  ["/votes", "Votes"],
  ["/bills", "Bills"],
  ["/members", "Members"],
  ["/parties", "Parties"],
  ["/committees", "Committees"],
] as const;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <nav>
            {nav.map(([href, label]) => (
              <Link key={href} href={href}>
                {label}
              </Link>
            ))}
          </nav>
        </header>
        <main>{children}</main>
        <footer className="muted">
          Data from Congress.gov, the Office of the Clerk of the House, and the US Senate.{" "}
          <Link href="/methodology">Methodology</Link> · <Link href="/data">Data sources</Link>
        </footer>
      </body>
    </html>
  );
}

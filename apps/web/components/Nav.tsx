"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  ["/", "Feed"],
  ["/votes", "Votes"],
  ["/bills", "Bills"],
  ["/members", "Members"],
  ["/parties", "Parties"],
  ["/committees", "Committees"],
] as const;

export function Nav() {
  const path = usePathname();
  return (
    <nav className="main">
      {LINKS.map(([href, label]) => {
        const on = href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`);
        return (
          <Link key={href} href={href} aria-current={on ? "page" : undefined}>
            {label}
          </Link>
        );
      })}
    </nav>
  );
}

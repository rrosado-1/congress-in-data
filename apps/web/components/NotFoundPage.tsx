"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { congressGovBillUrl, parseBillRoute } from "@/lib/bill-view";
import { parseCommitteeCode } from "@/lib/committee-code";
import { FIRST_CONGRESS } from "@/lib/congress";
import { billLabel, ordinal } from "@/lib/format";

/**
 * The site's 404. Under /bills it explains a bill the site doesn't have: the address isn't a bill,
 * or the bill isn't loaded yet (the backfill reads a few thousand bills an hour, and new bills
 * arrive with the 30-minute sync). A real bill number gets a link to its Congress.gov page.
 * Under /committees it explains a committee code the site doesn't hold.
 * A client component because a 404 page isn't given the route's params.
 */
export function NotFoundPage() {
  const parts = (usePathname() ?? "").split("/").filter(Boolean);
  if (parts[0] === "committees") {
    const parsed = parts.length === 2 ? parseCommitteeCode(parts[1]!) : null;
    return (
      <>
        <h1>No such committee</h1>
        <p className="lede">
          {parsed
            ? `The site holds no committee with the code ${parsed.code.toUpperCase()}.`
            : "Committee addresses use Congress.gov's committee code, like /committees/hsju00."}{" "}
          <Link href="/committees">See every committee</Link>.
        </p>
      </>
    );
  }
  if (parts[0] !== "bills") {
    return (
      <>
        <h1>Page not found</h1>
        <p className="lede">
          There&apos;s nothing at this address. <Link href="/">Go to the home page</Link>.
        </p>
      </>
    );
  }
  const route = parts.length === 4 ? parseBillRoute(parts[1]!, parts[2]!, parts[3]!) : null;
  if (!route) {
    return (
      <>
        <h1>No such bill</h1>
        <p className="lede">
          Bill addresses look like /bills/119/hr/30. <Link href="/bills">Find a bill</Link>.
        </p>
      </>
    );
  }
  const label = billLabel(route.id);
  const external = congressGovBillUrl(route.congress, route.type, route.number);
  return (
    <>
      <h1>{label} isn&apos;t here yet</h1>
      <p className="lede">
        {route.congress < FIRST_CONGRESS
          ? `The site holds bills from the ${ordinal(FIRST_CONGRESS)} Congress on.`
          : `Bills of the ${ordinal(route.congress)} Congress are still being added from Congress.gov, or this number hasn't been introduced.`}{" "}
        <a href={external}>Look for {label} on Congress.gov</a>, or <Link href="/bills">browse the bills added so far</Link>.
      </p>
    </>
  );
}

import type { Metadata } from "next";
import { pageMetadata } from "@/lib/site";
import { DataStatus } from "@/components/DataStatus";

export const metadata: Metadata = pageMetadata({
  title: "Data sources",
  description: "Where the site's data comes from: House and Senate roll calls, members, bills and committees, and when each sync job last ran.",
  path: "/data",
});

export default function DataPage() {
  return (
    <>
      <h1>Data sources and attribution</h1>
      <p className="lede">Everything here comes from public records, checked against each other before it&apos;s shown.</p>
      <dl className="defs">
        <dt>House roll calls</dt>
        <dd>
          The Office of the Clerk of the House publishes each roll call as XML at{" "}
          <a href="https://clerk.house.gov/Votes">clerk.house.gov</a>. Each one is also compared with the copy on{" "}
          <a href="https://www.congress.gov">Congress.gov</a>.
        </dd>
        <dt>Senate roll calls</dt>
        <dd>
          The Senate publishes each roll call as XML at <a href="https://www.senate.gov/legislative/votes_new.htm">senate.gov</a>.
          Congress.gov has no Senate vote data, so these aren&apos;t cross-checked.
        </dd>
        <dt>Members, party history and caucus</dt>
        <dd>
          From the <a href="https://github.com/unitedstates/congress-legislators">congress-legislators</a> project, which is
          maintained by volunteers, not by Congress. It supplies member IDs, the Senate&apos;s member codes, dated party
          changes and which party each independent caucuses with. Where its party for a member differs from the party printed
          on a roll call, the roll call&apos;s letter is what the site shows next to the member.
        </dd>
        <dt>Bills, committees</dt>
        <dd>From the Congress.gov API, run by the Library of Congress. Coming in a later update.</dd>
        <dt>How fresh it is</dt>
        <dd>Once automatic syncing is on, new votes are checked every 30 minutes and the last week is rechecked nightly. Each page shows when its data was last updated, and <a href="#status">Data status</a> below shows each sync job&apos;s latest run.</dd>
      </dl>
      <DataStatus />
    </>
  );
}

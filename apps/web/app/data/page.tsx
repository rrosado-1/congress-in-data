import type { Metadata } from "next";
import Link from "next/link";
import { pageMetadata } from "@/lib/site";
import { ISSUES_URL, reportsOpen } from "@/lib/report";
import { DataStatus } from "@/components/DataStatus";

export const metadata: Metadata = pageMetadata({
  title: "Data sources",
  description: "Where the site's data comes from: House and Senate roll calls, members, bills and committees, and when each sync job last ran.",
  path: "/data",
});

/*
 * Every statement about a source below is either what the site itself does or what the source's
 * own pages say, as read on Dec 2, 2026:
 * - senate.gov's votes page: roll calls are "compiled through the Senate Legislative Information
 *   System by the Senate bill clerk under the direction of the secretary of the Senate". Its usage,
 *   privacy and content-responsibility pages state no terms for reusing them.
 * - clerk.house.gov: no terms of use or reuse statement found.
 * - api.congress.gov and its GitHub repository: an API key is required and the rate limit is 5,000
 *   requests an hour; no licence stated. api.congress.gov's "Legal" link goes to the Library of
 *   Congress's general legal page (www.loc.gov/legal), which does state conditions. Congress.gov is maintained by the
 *   Library of Congress (National Archives, "What's online").
 * - congress-legislators' README: "maintained through a combination of manual edits by volunteers"
 *   and automated imports; dedicated to the public domain (CC0 1.0).
 * - unitedstates/congress's README: "a community-run project"; dedicated to the public domain (CC0 1.0).
 */
export default function DataPage() {
  const open = reportsOpen();
  return (
    <>
      <h1>Data sources and attribution</h1>
      <p className="lede">
        Everything here is copied from public records into the site&apos;s own database, checked against each other where two
        sources cover the same thing, and shown as the records give it. The site isn&apos;t run by Congress, the Library of
        Congress or any of the projects below.
      </p>

      <section className="sec" id="sources">
        <h2>Sources</h2>
        <dl className="defs">
          <dt>House roll calls: the Office of the Clerk of the House</dt>
          <dd>
            Each roll call, with every member&apos;s vote, as the XML file the Clerk publishes at{" "}
            <a href="https://clerk.house.gov/Votes">clerk.house.gov</a>. Each one is also compared with the copy on Congress.gov
            (below); one whose totals or positions disagree is held back (see{" "}
            <Link href="/methodology">Methodology</Link>).
            <p className="note">Read by the incremental sync, with the last week reread by the nightly one. We found no stated terms of use for these files.</p>
          </dd>
          <dt>Senate roll calls: the Senate</dt>
          <dd>
            Each roll call as the XML file published on <a href="https://www.senate.gov/legislative/votes_new.htm">senate.gov</a>,
            which says its vote results are compiled by the Senate bill clerk under the direction of the Secretary of the Senate.
            The Congress.gov API has House roll calls; we found no Senate roll-call data in it, so these aren&apos;t cross-checked.
            <p className="note">Read by the incremental sync, with the last week reread by the nightly one. We found no stated terms for reusing these files on senate.gov.</p>
          </dd>
          <dt>Bills, laws and committee names: the Congress.gov API</dt>
          <dd>
            Bills and resolutions with their actions, cosponsors and committee referrals; the Congressional Research Service&apos;s summaries
            and subject terms (topics) for them; the list of laws, to check which bills became law;
            committee and subcommittee names; and the House&apos;s roll calls, for the cross-check above. From the{" "}
            <a href="https://api.congress.gov/">Congress.gov API</a>. Congress.gov is the Library of Congress&apos;s legislative
            information site.
            <p className="note">
              Changed bills, new summaries and topics are read by the incremental sync (topics are read again when a bill changes, and every two weeks during its Congress); the cross-check, committee names and the list of laws by the nightly
              one. The API needs a key and allows 5,000 requests an hour. No licence is stated for its data; the API links to the
              Library of Congress&apos;s general{" "}
              <a href="https://www.loc.gov/legal/">legal notices</a>.
            </p>
          </dd>
          <dt>Member photos: Congress.gov</dt>
          <dd>
            Each member&apos;s photo is the one on their Congress.gov profile, shown from Congress.gov&apos;s own address (the link
            comes from the Congress.gov API&apos;s member list). Congress.gov gives a credit with each photo, such as &ldquo;Image
            courtesy of the Member&rdquo; or &ldquo;Official U.S. Senate Photo&rdquo;, and the member&apos;s page shows it under
            the photo. Without a photo, the member&apos;s initials stand in.
            <p className="note">Links and credits are read by the nightly sync. We found no stated reuse terms for these photos on Congress.gov beyond the credit it gives with each one.</p>
          </dd>
          <dt>Members, party history and committee rosters: congress-legislators</dt>
          <dd>
            Members and their terms, their Bioguide IDs and the Senate&apos;s member codes, dated party changes, which party each
            independent caucuses with, and who sits on each committee, from the{" "}
            <a href="https://github.com/unitedstates/congress-legislators">congress-legislators</a> project. Its README says it
            is maintained by volunteers&apos; edits and automated imports. Where its party for a
            member differs from the party printed on a roll call, the roll call&apos;s letter is what the site shows next to the
            member.
            <p className="note">Read by the nightly sync, and more often in the week after a new session starts, when new members appear. The project is dedicated to the public domain (CC0 1.0), as its README states.</p>
          </dd>
        </dl>
      </section>

      <section className="sec" id="credits">
        <h2>Credits</h2>
        <p className="note">This site depends on two open projects, both dedicated to the public domain (CC0 1.0):</p>
        <dl className="defs">
          <dt>
            <a href="https://github.com/unitedstates/congress-legislators">unitedstates/congress-legislators</a>
          </dt>
          <dd>Members, terms, party and caucus history, ID crosswalks and committee rosters.</dd>
          <dt>
            <a href="https://github.com/unitedstates/congress">unitedstates/congress</a>
          </dt>
          <dd>
            A community-run project whose bill-status rules this site ports to derive each bill&apos;s stage from its actions (see{" "}
            <Link href="/methodology#stages">Methodology</Link>).
          </dd>
        </dl>
      </section>

      <section className="sec" id="freshness">
        <h2>How fresh it is</h2>
        <p className="note" style={{ maxWidth: "68ch" }}>
          The sync has three jobs. The incremental one reads new roll calls and bill changes; it is set to run every 30
          minutes. The nightly one rereads the last week, reloads members and committees and recomputes the party statistics; it
          is set to run early each morning, Eastern time. While earlier bills are still loading, a backfill job carries on with
          them, an hour at a time. Those are the intended schedules, not a promise: the table below shows when each job actually
          last ran, and each page shows when its data was last updated.
        </p>
      </section>

      <DataStatus />

      <section className="sec" id="corrections">
        <h2>Corrections</h2>
        <p className="note" style={{ maxWidth: "68ch" }}>
          If something looks wrong (a member&apos;s vote, a total, a party, a bill&apos;s stage, a committee seat), tell us the page
          and what the official record shows.{" "}
          {open ? (
            <>
              Use <b>Report a problem with this page</b> at the bottom of any page. Reports go to a private table that visitors
              can&apos;t read. You can also open an issue on the project&apos;s{" "}
              <a href={ISSUES_URL}>GitHub issue tracker</a>; issues there are public.
            </>
          ) : (
            <>
              The report form at the bottom of each page isn&apos;t open yet. Until it is, open an issue on the project&apos;s{" "}
              <a href={ISSUES_URL}>GitHub issue tracker</a>. Issues there are public, so leave out anything private.
            </>
          )}
        </p>
        <p className="note" style={{ maxWidth: "68ch" }}>
          Errors in how this site reads or counts the records are fixed here. Errors in a source itself are passed on to that
          source, since the site shows what the record says. Each report ends up fixed, passed on, or closed with the reason the
          page is right.
        </p>
      </section>

      <section className="sec" id="privacy">
        <h2>Privacy</h2>
        <p className="note" style={{ maxWidth: "68ch" }}>
          The site sets no cookies and runs no analytics of its own. Its fonts are served from the site itself. Pages are served
          by Vercel and the data is stored with Supabase.
        </p>
        <p className="note" style={{ maxWidth: "68ch" }}>
          {open ? "The report form" : "Once the report form opens, it"} stores your message, the email address if you give one,
          and the page you sent it from. To limit how many reports one visitor can send, it also stores a keyed hash of your IP
          address, never the address itself; a report&apos;s hash is erased at the first report stored after it&apos;s a day old. The form&apos;s bot check is
          Cloudflare Turnstile, which loads only when you open the form.
        </p>
      </section>
    </>
  );
}

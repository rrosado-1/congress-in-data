import type { Metadata } from "next";

export const metadata: Metadata = { title: "Methodology" };

export default function MethodologyPage() {
  return (
    <>
      <h1>Methodology and definitions</h1>
      <p className="lede">How the site counts votes and groups members by party.</p>
      <dl className="defs">
        <dt>Roll call vote</dt>
        <dd>
          A recorded vote in which each member&apos;s position is published. Voice votes and unanimous consent leave no
          member-level record, so they aren&apos;t counted here.
        </dd>
        <dt>Positions</dt>
        <dd>
          Yea and Aye count as yea; Nay and No count as nay. &ldquo;Present&rdquo; and &ldquo;Not voting&rdquo; are kept
          separate. In an impeachment trial, Guilty counts as yea and Not guilty as nay. The wording each chamber published is kept.
        </dd>
        <dt>Party groups and independents*</dt>
        <dd>
          Each member is counted with the party they caucus with on the day of the vote, as recorded by the
          congress-legislators project. An independent who caucuses with a party is counted with that party and marked I*,
          whichever party that is. An independent with no caucus on record is shown as their own group. A member who switches
          party mid-term is counted with their old party for votes before the switch and their new one after.
        </dd>
        <dt>Party unity vote</dt>
        <dd>A vote where most Democrats* voted one way and most Republicans voted the other.</dd>
        <dt>Bipartisan</dt>
        <dd>A vote where most Democrats* and most Republicans voted the same way.</dd>
        <dt>Broke with their party</dt>
        <dd>A member who voted yea or nay against the way most of their party group voted. Present and not voting don&apos;t count.</dd>
        <dt>Senate nomination votes</dt>
        <dd>
          Votes on confirming nominees, including cloture on a nomination, are marked Nomination. They&apos;re left out of
          party statistics by default, because the Senate holds many of them along party lines; you can switch them on where
          those statistics appear.
        </dd>
        <dt>Speaker elections</dt>
        <dd>
          When the House elects a Speaker, members name a candidate instead of voting yea or nay. These votes show each
          candidate&apos;s total and how many members of each party named them, and they&apos;re left out of every party
          statistic, since there are no yea and nay sides. Their checks compare each candidate&apos;s count with the
          Clerk&apos;s official totals by candidate.
        </dd>
        <dt>Checks before a vote is shown</dt>
        <dd>
          Every vote&apos;s member positions must add up to the official totals the chamber published, and for the House to
          the Clerk&apos;s totals for each party, and every voter must match a known member. House votes are also compared with
          Congress.gov&apos;s copy. A vote that fails a check is held back until it&apos;s fixed. A House vote that Congress.gov
          doesn&apos;t list yet is still shown, since the Clerk&apos;s record is the official one.
        </dd>
        <dt>Times</dt>
        <dd>All dates and times are Eastern.</dd>
      </dl>
    </>
  );
}

import type { Metadata } from "next";

export const metadata: Metadata = { title: "Methodology" };

export default function MethodologyPage() {
  return (
    <>
      <h1>Methodology and definitions</h1>
      <p className="lede">How the site counts votes, groups members by party and follows bills.</p>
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
        <dt id="stages">Bill stages</dt>
        <dd>
          Each bill&apos;s stage is worked out from its actions on Congress.gov, read oldest first, with the rules of the
          unitedstates/congress project&apos;s bill_info script: Introduced, Referred to committee, Reported by committee,
          Passed one chamber, Passed both chambers, Presented to President, Became law, Vetoed, Veto overridden and Failed
          passage, plus Agreed to (where a simple or concurrent resolution ends) and Sent to the states (a constitutional
          amendment, which skips the President). A bill page marks the action that set the stage. Where an action cites a roll
          call the site holds, the vote&apos;s own result decides whether it passed. A bill Congress.gov lists as a law is
          &ldquo;Became law&rdquo; whatever its actions say. An action whose wording no rule recognizes leaves the stage where it
          was, and is counted so the rules can be extended. For a bill that failed, the tracker shows the chambers that had
          passed it first, read from those passages in its actions. Until a bill&apos;s stage is worked out, only Introduced is
          marked.
        </dd>
        <dt>Bill actions</dt>
        <dd>
          Congress.gov often records one step two or three times: the chamber&apos;s own record and the Library of
          Congress&apos;s copy. Records on the same day with the same wording (setting aside the prefix and record citation one
          of them adds), or citing the same roll call, are shown once, in the chamber&apos;s own words. Records that name
          different committees stay separate, even with the same words on the same day: two committees holding markups is two
          steps. A copy that names no committee joins the record that does.
        </dd>
        <dt>Sponsors and cosponsors</dt>
        <dd>
          A sponsor&apos;s party is the one they had on the day the bill was introduced, and a cosponsor&apos;s the one they had
          on the day they signed on, counted the same way as votes (independents with the party they caucus with, marked I*).
          Cosponsors who withdrew are listed apart and not counted. Someone the member records don&apos;t list yet shows without
          a party until they do.
        </dd>
        <dt>Votes and bills</dt>
        <dd>
          A roll call is linked to the bill its own record names (the House Clerk&apos;s or the Senate&apos;s). When the record
          names none, it&apos;s linked to the bill whose Congress.gov actions cite it. When the two name different measures, as
          when the House votes on the rule that brings a bill to the floor, the vote page says so and follows the roll
          call&apos;s record; the bill page lists that vote under Related votes.
        </dd>
        <dt>Times</dt>
        <dd>All dates and times are Eastern.</dd>
      </dl>

      <section className="sec" id="feed">
        <h2>Activity feed</h2>
        <dl className="defs">
          <dt>What it shows</dt>
          <dd>
            The home page lists, day by day, every published roll call, each bill that reached a new stage, and how many bills
            and resolutions each chamber introduced. Referrals to committee, new cosponsors and procedural steps aren&apos;t
            listed, since Congress records dozens a day; a committee report is. Votes held back by the checks above aren&apos;t
            listed either.
          </dd>
          <dt>Bills reaching a stage</dt>
          <dd>
            A bill appears on the day it reached the stage it&apos;s at now, from Reported by committee on. The site keeps each
            bill&apos;s current stage, not every stage it passed through, so when a bill moves on, its entry moves to the new
            stage and day: a bill that passed the House on Monday and the Senate on Thursday is listed once, on Thursday, as
            having passed both chambers. The roll calls themselves stay listed on their own days.
          </dd>
          <dt>Headlines</dt>
          <dd>
            Each headline is put together by the site from the record: the chamber, whether the question passed (from the
            result the chamber published), the kind of question and the measure&apos;s number, and the official yea and nay
            totals. When the result doesn&apos;t say whether the question passed, the headline says the chamber voted on it.
            Party tallies count independents with the party they caucus with, marked *.
          </dd>
          <dt>Days and chambers</dt>
          <dd>
            Days are Eastern. A roll call belongs to the day it was taken; a bill&apos;s step and its introduction to the day
            Congress.gov gives. Steps that aren&apos;t one chamber&apos;s alone (passing both chambers, going to the President,
            becoming law, a veto) show under both the House and the Senate.
          </dd>
          <dt>Updates</dt>
          <dd>
            The feed is rebuilt after each sync that stores new or changed votes or bills, about every 30 minutes, and once a
            night. While the bill load of a new Congress is still running, bill steps and counts of new bills can be incomplete.
          </dd>
        </dl>
      </section>
    </>
  );
}

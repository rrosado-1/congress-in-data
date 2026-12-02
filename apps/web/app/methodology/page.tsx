import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Methodology" };

export default function MethodologyPage() {
  return (
    <>
      <h1>Methodology and definitions</h1>
      <p className="lede">How the site counts votes, groups members by party, works out party statistics and follows bills.</p>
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
        <dt id="nominations">Senate nomination votes</dt>
        <dd>
          Votes on confirming nominees, including cloture on a nomination, are marked Nomination. They&apos;re left out of
          party statistics by default, because the Senate holds many of them along party lines; you can switch them on where
          those statistics appear, such as the <Link href="/parties">Parties</Link> page. Missed votes always count them, since a
          vote is missed whatever the question.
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

      <section className="sec" id="party-statistics">
        <h2>Party statistics</h2>
        <p className="note">
          The figures on the <Link href="/parties">Parties</Link> page. They count published roll calls only: votes held back by
          the checks above and Speaker elections are left out. Members are grouped as above, so independents who caucus with a
          party count with it and are marked *.
        </p>
        <dl className="defs">
          <dt id="party-side">A party&apos;s side</dt>
          <dd>
            On each roll call, the way more of the party&apos;s members voted: yea if more of them voted yea than nay, nay if
            more voted nay. Members who answered present or didn&apos;t vote aren&apos;t counted. If as many voted yea as nay,
            or none voted either way, the party has no side on that vote. Only Democrats* and Republicans have a side; an
            independent who caucuses with neither party is counted on their own, with no side and no unity score.
          </dd>
          <dt id="party-unity">Party unity vote</dt>
          <dd>
            A roll call where the Democrats&apos;* side and the Republicans&apos; side were opposite: most Democrats* voted yea
            and most Republicans nay, or the other way round. This is the site&apos;s own rule, stated here in full; other
            sources that publish party unity figures may draw the line differently, so their numbers can differ.
          </dd>
          <dt id="bipartisan">Bipartisan vote</dt>
          <dd>
            A roll call where both parties had a side and it was the same side. This includes lopsided and unanimous votes, so a
            vote counts as bipartisan however few members of either party voted the other way.
          </dd>
          <dt id="neither">Neither</dt>
          <dd>A roll call where at least one party had no side: its members split evenly, or none of them voted yea or nay.</dd>
          <dt id="unity-score">Unity score</dt>
          <dd>
            How often a member voted with their party&apos;s side on party unity votes: their votes with the party divided by
            all their yeas and nays on those votes. Present and not voting are left out. A member who changed caucus during a
            Congress is counted with each caucus for the votes cast in it. The Speaker&apos;s score counts the votes the Speaker
            cast, like anyone else&apos;s. A party&apos;s unity on the Parties page pools all its members: the share of all
            their yeas and nays on party unity votes that went with the party&apos;s side.
          </dd>
          <dt id="against-party">Votes against the party</dt>
          <dd>
            A yea or nay opposite the member&apos;s own party&apos;s side, counted only on party unity votes. The Parties page
            lists the members with the most of these and the latest ones.
          </dd>
          <dt id="broke-with-party">Broke with their party (vote pages)</dt>
          <dd>
            Each vote page lists who broke with their party on that roll call: anyone who voted yea or nay against the way most
            of their own party group voted, whatever the other party did. Present and not voting don&apos;t count. This mark
            is broader than the count above: on a bipartisan vote, or one where the other party had no side, a member can
            break with their party on the vote page without it counting as a vote against the party in the statistics. The
            vote-page mark also shows on nomination votes, even while the nomination switch leaves them out of the
            statistics.
          </dd>
          <dt id="missed-votes">Missed votes</dt>
          <dd>
            The roll calls a member didn&apos;t vote in (listed as Not voting) divided by the roll calls the chamber&apos;s
            record lists them on. Every sitting member is listed on every roll call, as Not voting if absent, so for nearly
            every member this is every roll call in their chamber while they served: a member who joined or left during a
            Congress is counted only for their time in office, and a vacant seat counts against no one. Nomination votes count;
            Speaker elections don&apos;t.
          </dd>
          <dt id="speaker">The Speaker</dt>
          <dd>
            The House record lists the Speaker only on the roll calls the Speaker votes in, and never as Not voting, so the
            record can&apos;t show a missed vote. The site gives the Speaker no missed-vote rate, only this note. The site
            finds this from the record itself, not from a list of names. A member who was Speaker for only part of a Congress
            is listed as Not voting at other times, so they do get a missed-vote rate, over the roll calls that list them.
          </dd>
          <dt id="delegates">Delegates and the Resident Commissioner</dt>
          <dd>
            The House&apos;s delegates and the Resident Commissioner of Puerto Rico are listed only on the roll calls they may
            vote in, a small share of the House&apos;s roll calls. Their missed-vote rate is over those roll calls, not all of
            them, and their votes count in party statistics like anyone else&apos;s.
          </dd>
          <dt id="nomination-switch">The nomination switch</dt>
          <dd>
            Senate nomination votes are left out of party unity votes, bipartisan votes, unity scores and votes against the
            party unless you switch them on. The switch changes a chamber&apos;s figures only if it held nomination votes; so
            far only the Senate has.
          </dd>
          <dt>Updates</dt>
          <dd>
            Party statistics are worked out again after each sync that stores new or changed votes, and once a night. If that
            fails, the previous figures stay up until the next one succeeds.
          </dd>
        </dl>
      </section>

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

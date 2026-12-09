import type { Metadata } from "next";
import { pageMetadata } from "@/lib/site";
import Link from "next/link";
import { Fragment } from "react";
import { percent } from "@/lib/vote-tags";
import { tagSettings } from "@/lib/votes";
import { GLOSSARY } from "@/lib/glossary";

export const metadata: Metadata = pageMetadata({
  title: "Methodology",
  description: "How the site counts votes, groups members by party, works out party statistics, follows bills and records committee membership.",
  path: "/methodology",
});

export default async function MethodologyPage() {
  const tags = await tagSettings();
  return (
    <>
      <h1>Methodology and definitions</h1>
      <p className="lede">How the site counts votes, groups members by party, works out party statistics and follows bills.</p>
      <div className="withtoc">
        <aside className="toc">
          <nav aria-label="On this page">
            <h2>On this page</h2>
            <ol>
              {SECTIONS.map((x) => (
                <li key={x.id}>
                  <a href={`#${x.id}`}>{x.label}</a>
                </li>
              ))}
            </ol>
          </nav>
          <div className="kbox">
            <h2>Key terms</h2>
            <ul>
              {GLOSSARY.map((t) => (
                <li key={t.key}>
                  <a href={`#term-${t.key}`}>{t.term}</a>
                </li>
              ))}
            </ul>
          </div>
        </aside>
        <div className="tocbody">
          <section id="basics">
            <h2 className="sr">Votes, parties and bills</h2>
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
          </section>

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
                Party statistics are worked out again after each sync that stores new or changed votes, and after each nightly sync. If that
                fails, the previous figures stay up until the next one succeeds.
              </dd>
            </dl>
          </section>

          <section className="sec" id="vote-similarity">
            <h2>Who members vote with</h2>
            <p className="note">
              Each member&apos;s page lists the five members they most often voted the same way as, and the five they least often did.
              It counts the same published roll calls as the party statistics above, and nothing else: no Speaker elections, and no
              votes held back by the checks.
            </p>
            <dl className="defs">
              <dt id="similarity-pairs">Who is compared</dt>
              <dd>
                Members of the same chamber in the same Congress. A senator is never compared with a representative, and a member who
                served in both chambers during a Congress gets a separate pair of lists for each.
              </dd>
              <dt id="similarity-shared">Shared votes</dt>
              <dd>
                The roll calls on which both members voted yea or nay. If either of them answered present or didn&apos;t vote, the
                roll call isn&apos;t counted for that pair at all, as agreement or as disagreement. So missing a vote never makes two
                members look more or less alike.
              </dd>
              <dt id="similarity-agreement">Agreement</dt>
              <dd>
                The shared votes on which both voted the same way (both yea or both nay), divided by all their shared votes. Party
                doesn&apos;t enter into it: two members are compared only on how each of them voted.
              </dd>
              <dt id="similarity-minimum">At least 50 shared votes</dt>
              <dd>
                A pair is compared only once they have at least 50 shared votes, so a member who served a few weeks, or the first
                weeks of a new Congress, can&apos;t show a 100% match from a handful of votes. A member with no one to compare with
                yet gets a note instead of the lists.
              </dd>
              <dt id="similarity-order">Order and ties</dt>
              <dd>
                The most alike are the five with the highest agreement, and the least alike the five with the lowest among the
                rest, so nobody appears in both. When two members have the same agreement, the one with more shared votes comes
                first, then the lower Bioguide ID. A member compared with nine or fewer others has a shorter second list.
              </dd>
              <dt id="similarity-parties">Independents and nominations</dt>
              <dd>
                Each member is labeled with their party on their latest roll call that Congress. An independent who caucuses with a
                party is marked I* (as elsewhere on the site), and counted with that party wherever the site groups members. Senate
                nomination votes are left out unless the{" "}
                <a href="#nomination-switch">nomination switch</a> on the member&apos;s page counts them, as for party statistics.
              </dd>
              <dt>Updates</dt>
              <dd>The lists are worked out again with the party statistics, after each sync that stores new or changed votes.</dd>
            </dl>
          </section>

          <section className="sec" id="pass-line">
            <h2>What a vote needed to pass</h2>
            <p className="note">
              The yellow line on a vote&apos;s yea–nay bar marks how many yeas it needed. Yeas fill the bar from the left, so a vote
              whose yeas reach the line passed by its rule. The rule comes from the official record: the Senate&apos;s majority
              requirement on each roll call, and the fraction in the House Clerk&apos;s vote type (&ldquo;2/3 YEA-AND-NAY&rdquo; for
              a motion to suspend the rules or a veto override). When the House record names no fraction, the vote is shown as
              needing a simple majority, the House&apos;s usual rule, and the line&apos;s label says it&apos;s assumed. On the rare
              vote where the published result disagrees with its stated rule, no line is drawn.
            </p>
            <p className="note">
              The check or X beside a vote&apos;s result says whether the question passed or failed, read from the result the
              chamber published: &ldquo;Agreed to&rdquo;, &ldquo;Confirmed&rdquo;, &ldquo;Passed&rdquo; or &ldquo;Sustained&rdquo;
              gets a check, and &ldquo;Rejected&rdquo;, &ldquo;Failed&rdquo; or &ldquo;Defeated&rdquo; an X. It describes the question
              voted on, so a check on a motion to table means the tabling succeeded, and &ldquo;Veto Sustained&rdquo; gets an X
              because the vote to override failed. On a member&apos;s page it is the vote&apos;s outcome, not how that member voted.
              On the Votes list and a Speaker election&apos;s own page, the election gets a check when someone won a majority. A
              result that says neither gets no mark.
            </p>
            <dl className="defs">
              <dt>Simple majority</dt>
              <dd>
                More yeas than nays among those voting; a tie fails. The line is just past the middle of the bar. In the Senate the Vice
                President can break a tie, and a tie broken that way reaches the line.
              </dd>
              <dt>Two-thirds</dt>
              <dd>At least twice as many yeas as nays among those voting. The line is two-thirds of the way along.</dd>
              <dt>Three-fifths</dt>
              <dd>
                In the Senate, three-fifths of the senators listed on the roll call, usually 60 of 100, however many vote; most cloture
                votes on legislation need it. Senators who didn&apos;t vote aren&apos;t on the bar, so the line sits further right
                when some are absent, and at the end of the bar when even every yea and nay together falls short. Cloture on
                a single nomination needs only a simple majority; the line follows whatever rule the Senate&apos;s record states for
                each vote. In the House, three-fifths of those voting.
              </dd>
            </dl>
          </section>

          <section className="sec" id="vote-tags">
            <h2>Vote tags</h2>
            <p className="note">
              Labels on the <Link href="/votes">Votes</Link> list and vote pages that pick out kinds of roll calls; the list can be
              filtered to one. They count published yea-or-nay roll calls, not Speaker elections, and group members as above. A roll
              call with no yea or nay votes, such as a quorum call, gets no tags. The margins below are settings the site can change.
            </p>
            <dl className="defs">
              <dt id="tag-switch">Switches to flip the result</dt>
              <dd>
                The fewest members who, moving from the winning side to the losing side, would have changed the result, given the
                majority the vote needed: more yeas than nays for a simple majority (a tie fails), twice as many yeas as nays for
                two-thirds of those voting, and three-fifths of the senators listed on the roll call (60 of 100) for three-fifths
                (in the House, three-fifths of those voting). A tie the Vice President broke takes one switch. Whether a vote
                passed is taken from its published result, or, where its wording isn&apos;t a familiar one, from that majority. When flipping it would take more switches than there are members on
                the winning side (a cloture vote failing 58-1 with many senators absent), its switches are unknown.
              </dd>
              <dt id="tag-close">Close</dt>
              <dd>
                {tags.close_max_switch_house} or fewer House members, or {tags.close_max_switch_senate} or fewer senators, switching
                sides would have changed the result, and at least that many Democrats* and Republicans actually voted against their
                own party&apos;s side. A narrow vote along party lines isn&apos;t close by this test: with every member voting with
                their party, the result was never really in doubt. Close votes are highlighted on the Votes list. If a vote&apos;s
                published result doesn&apos;t match the majority it says it needed, its switches are unknown and it isn&apos;t
                tagged close.
              </dd>
              <dt id="tag-party-line">Party-line</dt>
              <dd>
                A <a href="#party-unity">party unity vote</a> where every Democrat* and Republican who voted yea or nay took their
                party&apos;s side.
              </dd>
              <dt>Bipartisan</dt>
              <dd>
                A <a href="#bipartisan">bipartisan vote</a>, as defined above.
              </dd>
              <dt id="tag-lopsided">Lopsided</dt>
              <dd>The larger side had {percent(tags.lopsided_share)} or more of the yea and nay votes.</dd>
              <dt id="tag-majority-lost">Majority party lost</dt>
              <dd>
                The side of the party with more members listed on the roll call lost. With equal numbers, or if that party had no
                side, no party lost.
              </dd>
              <dt id="tag-tie-breaker">VP tie-breaker</dt>
              <dd>The Senate tied and the Vice President cast the deciding vote.</dd>
            </dl>
          </section>

          <section className="sec" id="committees">
            <h2>Committees</h2>
            <p className="note">
              Committee names come from Congress.gov; who sits on each committee comes from the congress-legislators project&apos;s committee
              rosters; bill activity is each bill&apos;s committee record on Congress.gov.
            </p>
            <dl className="defs">
              <dt>Where it comes from</dt>
              <dd>
                At each nightly sync the site reads Congress.gov&apos;s list of the Congress&apos;s House, Senate and joint committees and their
                subcommittees, by Congress.gov&apos;s committee code (such as HSJU00 for House Judiciary; codes ending in 00 are full committees).
                Names are kept for each Congress, so a committee renamed in a later Congress keeps its old name on that Congress&apos;s pages. Where
                Congress.gov doesn&apos;t list a committee, the name comes from the{" "}
                <a href="https://github.com/unitedstates/congress-legislators">congress-legislators</a> project, which also supplies each
                committee&apos;s website and jurisdiction text. Congress.gov publishes no committee membership; the rosters are congress-legislators&apos;
                files, read in the same sync.
              </dd>
              <dt id="committee-history">Rosters over time</dt>
              <dd>
                The roster file is a snapshot of today&apos;s committees, with no start or end dates. The site compares each nightly sync&apos;s snapshot with
                the last one and keeps, for each member on each committee, the first and last day it saw them there. So the dates are when the site
                saw a change, within a day, not when the House or Senate made it, and pages say &ldquo;seen from&rdquo; and &ldquo;until&rdquo;
                rather than joined and left. Nothing is known from before the first snapshot: a member who left a committee earlier in the Congress
                doesn&apos;t appear on it, which is why each page says the date assignments are recorded from. Ranks and titles are as last seen,
                so a member who became chair shows as chair for the whole stint. A new Congress&apos;s rosters appear once the source publishes
                them, which can take weeks after January 3; until then the earlier Congress stays readable through its selector.
              </dd>
              <dt id="committee-sides">Sides and parties</dt>
              <dd>
                The roster lists each member on the majority or the minority side, in rank order; the committee page lists them that way.
                Titles are the roster&apos;s: Chair (for Chairman, Chairwoman and Chair), Vice Chair, Co-Chair, Ranking Member and Ex Officio.
                On a few committees, such as Senate Ethics, Intelligence and Indian Affairs, the minority&apos;s lead is its vice chair, so the
                site shows the vice chair where a ranking member would be. A joint committee ranks each chamber&apos;s members separately, and
                each member is labelled with their chamber. Ex officio members, who sit by virtue of another office (such as a full
                committee&apos;s chair and ranking member on its subcommittees), are listed last and left out of the party split. The party split
                counts members by party the same way the vote pages do: an independent who caucuses with a party counts with it and is marked
                I*, and an independent with no caucus is a group of their own.
              </dd>
              <dt id="committee-members">On member pages</dt>
              <dd>
                Each member&apos;s page lists the committees they sit on in the chosen Congress, each with their subcommittees beneath, and their
                title, side and rank (on a joint committee, their rank among their own chamber&apos;s members). An ex officio seat shows no rank.
                Seats the site saw end during the Congress are listed apart, with their dates. Seats come only from the congress-legislators
                rosters, so a seat they don&apos;t list isn&apos;t shown, and a member who takes office during the Congress appears once a
                roster lists them.
              </dd>
              <dt id="committee-counts">Bill counts</dt>
              <dd>
                Counts are of distinct bills and resolutions of the Congress shown, from the committee activity Congress.gov lists on each bill.
                <b> Referred</b>: the bill was referred to the committee. <b>Hearings</b>: Congress.gov lists hearings on it by the committee.
                <b> Marked up</b>: the committee held a markup. <b>Reported</b>: the committee reported it, or reported it as an original
                measure. <b>Discharged</b>: the committee was discharged from it. <b>Other activity</b>: activity Congress.gov doesn&apos;t name
                (&ldquo;Unknown&rdquo;). A bill with several kinds of activity is counted under each, once. How far referred bills got goes
                by each bill&apos;s stage as the site last derived it from its actions: reported by a committee (any committee) or any later
                stage; passed one or both chambers (for a simple resolution, agreed to; this includes bills sent to the President or vetoed);
                became law, including over a veto. A bill that failed a vote counts in neither of the last two. Bills stored before stages were
                derived, or loaded since and not yet reached, have no stage on record: they&apos;re left out of these figures and their shares,
                and the page says how many there are, until the site&apos;s status upkeep fills their stages in. A full committee&apos;s counts
                are for its own code only, so a bill isn&apos;t counted again for activity in its subcommittees; that activity is on each
                subcommittee&apos;s page. The full committee&apos;s page adds the subcommittees&apos; counts up in one line, where a bill active
                in more than one subcommittee is counted once for each. Until the bill load of a new Congress has finished, the counts
                grow as bills are stored.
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
                result the chamber published), the kind of question, the measure, and the official yea and nay totals. The
                measure goes by its short title when it has one (Laken Riley Act), with its number on the line below; a measure
                whose only title is a description (&ldquo;To amend title 38&hellip;&rdquo;) goes by its number, with the
                description below. A House roll call uses the name the House gave the measure that day. When the result doesn&apos;t say whether the question passed, the headline says the chamber voted on it.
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
                The feed is rebuilt after each sync that stores new or changed votes or bills, which is set to run every 30 minutes, and once a
                night. Until the bill load of a new Congress has finished, bill steps and counts of new bills can be incomplete.
              </dd>
            </dl>
          </section>

          <section className="sec" id="key-terms">
            <h2>Key terms</h2>
            <p className="note">The procedural words that come up in vote questions and bill actions, in plain English.</p>
            <dl className="defs">
              {GLOSSARY.map((t) => (
                <Fragment key={t.key}>
                  <dt id={`term-${t.key}`}>{t.term}</dt>
                  <dd>{t.def}</dd>
                </Fragment>
              ))}
            </dl>
          </section>
        </div>
      </div>
    </>
  );
}

const SECTIONS = [
  { id: "basics", label: "Votes, parties and bills" },
  { id: "party-statistics", label: "Party statistics" },
  { id: "vote-similarity", label: "Who members vote with" },
  { id: "pass-line", label: "What a vote needed to pass" },
  { id: "vote-tags", label: "Vote tags" },
  { id: "committees", label: "Committees" },
  { id: "feed", label: "Activity feed" },
  { id: "key-terms", label: "Key terms" },
];

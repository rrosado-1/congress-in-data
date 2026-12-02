import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Stamp } from "@/components/Stamp";
import { affiliationOn, billPath, parseBillId, shortTitle, stageText } from "@/lib/bill-view";
import { easternToday } from "@/lib/feed-view";
import { billLabel, chamberName, dayDate, mediumDate, ordinal, shortDate, voteTitle } from "@/lib/format";
import {
  affiliationDay,
  caucusLabel,
  count,
  memberHref,
  memberStatBlocks,
  missedNote,
  percent,
  pickNominations,
  statsBelongTo,
  type StatBlock,
} from "@/lib/member-stats";
import { getMemberBills, getMemberStats, SPONSORED_SHOWN, type DefectionVote, type MemberBills, type MemberStats } from "@/lib/members";
import { STATE_NAMES } from "@/lib/states";
import { groupName, POSITION_LABEL } from "@/lib/vote-math";
import { getMember, lastSynced } from "@/lib/votes";

type Params = Promise<{ bioguide: string }>;
type Search = Promise<Record<string, string | string[] | undefined>>;
const BIOGUIDE = /^[A-Z]\d{6}$/;
const POS_CLASS = { yea: "y", nay: "n", present: "v", not_voting: "v" } as const;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { bioguide } = await params;
  if (!BIOGUIDE.test(bioguide)) return { title: "Member" };
  const data = await getMember(bioguide);
  return { title: data ? data.member.full_name : "Member" };
}

export default async function MemberPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  const { bioguide } = await params;
  if (!BIOGUIDE.test(bioguide)) notFound();
  const includeNominations = pickNominations((await searchParams).nominations);
  const [data, synced] = await Promise.all([getMember(bioguide), lastSynced()]);
  if (data === undefined) return <p className="note">The database isn&apos;t connected yet.</p>;
  if (data === null) notFound();
  const { member, votes } = data;
  const [stats, bills] = await Promise.all([
    getMemberStats(bioguide, votes.map((v) => v.vote.id), includeNominations),
    getMemberBills(bioguide),
  ]);
  const term = member.terms[0];
  const place = term
    ? `${term.chamber === "senate" ? "Senator" : "Representative"} for ${STATE_NAMES[term.state] ?? term.state}${
        term.chamber === "house" && term.district !== null ? (term.district === 0 ? ", at large" : `, district ${term.district}`) : ""
      }`
    : "";
  const party = term ? (term.party === "Independent" && term.caucus ? `Independent, caucuses with the ${term.caucus}s*` : term.party) : "";
  const marked = stats?.state === "ok" ? stats.marked : new Map();
  const hasNominations = stats?.state === "ok" && stats.unity.some((r) => r.nomination);

  return (
    <>
      <Stamp what="Votes" at={synced} />
      <h1>{member.full_name}</h1>
      <p className="lede">
        {[party, place].filter(Boolean).join(" · ")}
        {term?.end_date && term.end_date < new Date().toISOString().slice(0, 10) ? ` · Term ended ${shortDate(term.end_date + "T12:00:00Z")}, ${term.end_date.slice(0, 4)}` : null}
      </p>
      <p className="note">
        Member ID {member.bioguide_id} ·{" "}
        <a href={`https://bioguide.congress.gov/search/bio/${member.bioguide_id}`}>Biographical Directory</a>
      </p>

      <Statistics stats={stats} bioguide={bioguide} includeNominations={includeNominations} member={member} />

      <BillsSection bills={bills} />

      <section className="sec">
        <h2>Recent votes</h2>
        {votes.length === 0 ? (
          <p className="note">No roll call votes on record yet.</p>
        ) : (
          <>
            {marked.size > 0 ? (
              <p className="note" style={{ marginBottom: 8 }}>
                <span className="pos n">Against party</span>: a yea or nay against most of their own party on a{" "}
                <Link href="/methodology#against-party">party unity vote</Link>
                {!includeNominations && hasNominations ? " (nomination votes left out)" : ""}.
              </p>
            ) : null}
            <div className="scroll">
              <table className="stack">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th className="l">Vote</th>
                    <th>{member.last_name}</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {votes.map((mv) => (
                    <tr key={mv.vote.id}>
                      <td data-l="Date" style={{ whiteSpace: "nowrap" }}>
                        {shortDate(mv.vote.voted_at)}
                        <br />
                        <span className="note">
                          {chamberName(mv.vote.chamber)} {mv.vote.roll_number}
                        </span>
                      </td>
                      <td data-l="" className="l">
                        <Link href={`/votes/${mv.vote.id}`}>{voteTitle(mv.vote)}</Link>
                        {mv.vote.nomination_ref ? <span className="note"> (nomination)</span> : null}
                      </td>
                      <td data-l={member.last_name}>
                        <span className={`pos ${POS_CLASS[mv.position]}`}>{POSITION_LABEL[mv.position]}</span>
                        {mv.party_at_vote !== mv.caucus_at_vote ? <div className="note">counted with {groupName(mv.caucus_at_vote)}</div> : null}
                        {marked.has(mv.vote.id) ? (
                          <div className="note">
                            <span className="pos n">Against party</span>
                          </div>
                        ) : null}
                      </td>
                      <td data-l="Result" style={{ whiteSpace: "nowrap" }}>
                        {mv.vote.result}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </>
  );
}

function Statistics({
  stats,
  bioguide,
  includeNominations,
  member,
}: {
  stats: MemberStats | { state: "not_ready" } | null;
  bioguide: string;
  includeNominations: boolean;
  member: NonNullable<Awaited<ReturnType<typeof getMember>>>["member"];
}) {
  if (!stats) return null;
  if (stats.state === "not_ready") {
    return (
      <section className="sec">
        <h2>Party unity and missed votes</h2>
        <p className="note" role="status">
          These figures appear once the site&apos;s database update is applied and the next sync has run.
        </p>
      </section>
    );
  }
  const blocks = memberStatBlocks(stats.unity, stats.missed, includeNominations, member);
  if (blocks.length === 0) return null;
  const switchShown = blocks.some((b) => b.hasNominations);
  const today = easternToday();
  return (
    <section className="sec">
      <h2>Party unity and missed votes</h2>
      {switchShown ? (
        <>
          <div className="chips" role="group" aria-label="Senate nomination votes" style={{ marginTop: 10 }}>
            <Link className="chip" href={memberHref(bioguide, false)} data-on={!includeNominations || undefined} aria-current={!includeNominations ? "true" : undefined}>
              Leave out nomination votes
            </Link>
            <Link className="chip" href={memberHref(bioguide, true)} data-on={includeNominations || undefined} aria-current={includeNominations ? "true" : undefined}>
              Count nomination votes
            </Link>
          </div>
          <p className="note">
            Party unity and votes against the party leave out Senate votes on nominations unless you count them. Missed votes count every roll call.{" "}
            <Link href="/methodology#nomination-switch">Why</Link>
          </p>
        </>
      ) : null}
      {blocks.map((b) => (
        <Block
          key={`${b.congress}-${b.chamber}`}
          b={b}
          titled={blocks.length > 1}
          noCaucus={affiliationOn({ ...member, terms: member.terms.filter((t) => t.chamber === b.chamber) }, affiliationDay(b.congress, today))?.caucus === "I"}
        />
      ))}
      <LatestAgainst latest={stats.latest.filter((d) => statsBelongTo(member, d.congress))} nominationsLeftOut={!includeNominations && switchShown} />
    </section>
  );
}

function Block({ b, titled, noCaucus }: { b: StatBlock; titled: boolean; noCaucus: boolean }) {
  const u = b.unity;
  const m = b.missed;
  const note = missedNote(m, b.chamber);
  return (
    <div style={{ marginTop: 18 }}>
      {titled ? (
        <h3>
          {ordinal(b.congress)} Congress, {chamberName(b.chamber)}
        </h3>
      ) : (
        <p className="note">
          {ordinal(b.congress)} Congress, {chamberName(b.chamber)}
        </p>
      )}
      <div className="figs" style={{ marginTop: 8 }}>
        <div>
          <b>{u && u.score !== null ? percent(u.score) : "–"}</b>
          <span>
            <Link href="/methodology#unity-score">Party unity</Link>
            {u && u.score !== null ? `: with their party on ${u.withParty.toLocaleString("en-US")} of ${count(u.withParty + u.againstParty, "party unity vote")}` : ""}
          </span>
        </div>
        <div>
          <b>{u ? u.againstParty.toLocaleString("en-US") : "–"}</b>
          <span>
            <Link href="/methodology#against-party">Votes against their party</Link>
          </span>
        </div>
        <div>
          <b>{m.kind === "rate" ? percent(m.rate) : "–"}</b>
          <span>
            <Link href="/methodology#missed-votes">Missed votes</Link>
            {m.kind === "rate" ? `: ${m.missed.toLocaleString("en-US")} of ${count(m.rollCalls, "roll call")}` : ""}
          </span>
        </div>
      </div>
      {!u ? (
        <p className="note">
          {noCaucus
            ? "An independent with no caucus isn't on either party's side, so there's no party unity score."
            : "No party unity votes on record yet, so there's no party unity score."}
        </p>
      ) : u.score === null ? (
        <p className="note">They didn&apos;t vote yea or nay on any of the {count(u.unityVotes, "party unity vote")}, so there&apos;s no score.</p>
      ) : null}
      {u && (u.present > 0 || u.notVoting > 0) ? (
        <p className="note">
          Not counted in the score: {u.present > 0 ? `${u.present.toLocaleString("en-US")} present` : ""}
          {u.present > 0 && u.notVoting > 0 ? " and " : ""}
          {u.notVoting > 0 ? `${u.notVoting.toLocaleString("en-US")} not voting` : ""} on party unity votes.
        </p>
      ) : null}
      {u?.independent ? <p className="note">* Independent on some or all of these votes; counted with the party they caucus with.</p> : null}
      {note ? (
        <p className="note">
          {note} <Link href={m.kind === "only_when_voting" ? "/methodology#speaker" : "/methodology#delegates"}>More</Link>
        </p>
      ) : null}
      {u && u.byCaucus.length > 1 ? (
        <div className="scroll" style={{ marginTop: 12, maxWidth: 560 }}>
          <p className="note">They changed caucus during this Congress, so each vote counts with the party they were in that day.</p>
          <table>
            <thead>
              <tr>
                <th>Counted with</th>
                <th>Party unity</th>
                <th>With</th>
                <th>Against</th>
              </tr>
            </thead>
            <tbody>
              {u.byCaucus.map((p) => (
                <tr key={p.caucus}>
                  <td>{caucusLabel(p.caucus, p.independent)}</td>
                  <td>{percent(p.score)}</td>
                  <td>{p.withParty.toLocaleString("en-US")}</td>
                  <td>{p.againstParty.toLocaleString("en-US")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

function LatestAgainst({ latest, nominationsLeftOut }: { latest: DefectionVote[]; nominationsLeftOut: boolean }) {
  if (latest.length === 0) return null;
  return (
    <div style={{ marginTop: 28 }}>
      <h3>Latest votes against their party</h3>
      <p className="note">
        Yea or nay against most of their own party on a party unity vote{nominationsLeftOut ? ", nomination votes left out" : ""}.
      </p>
      <ul className="clist">
        {latest.map((d) => (
          <li key={d.vote_id}>
            <Link href={`/votes/${d.vote_id}`}>{d.vote ? voteTitle(d.vote) : d.vote_id}</Link>
            {d.nomination ? <span className="note"> (nomination)</span> : null}
            <div className="note">
              {mediumDate(d.voted_at)}, {chamberName(d.chamber)}: voted {POSITION_LABEL[d.position].toLowerCase()}; most {caucusLabel(d.caucus, d.party_at_vote !== d.caucus)} voted{" "}
              {POSITION_LABEL[d.party_side].toLowerCase()}.
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function BillsSection({ bills }: { bills: MemberBills | null }) {
  if (!bills) return null;
  if (bills.state === "not_ready") {
    return (
      <section className="sec">
        <h2>Bills</h2>
        <p className="note">Bills appear once they&apos;ve loaded from Congress.gov.</p>
      </section>
    );
  }
  return (
    <section className="sec">
      <h2>Bills</h2>
      <p className="note">
        Sponsor of {count(bills.sponsoredTotal, "bill or resolution", "bills and resolutions")} · cosponsor of{" "}
        {count(bills.cosponsored, "bill or resolution", "bills and resolutions")} on record.
      </p>
      {bills.sponsored.length > 0 ? (
        <>
          <ul className="clist">
            {bills.sponsored.map((b) => {
              const path = billPath(b.id);
              const label = parseBillId(b.id) ? billLabel(b.id) : b.id;
              return (
                <li key={b.id}>
                  {path ? (
                    <Link className="bno" href={path}>
                      {label}
                    </Link>
                  ) : (
                    label
                  )}{" "}
                  {b.title ? shortTitle(b.title, 140) : null}
                  <div className="note">
                    {stageText(b.status_stage, b.status_detail)}
                    {b.status_date ? ` (${dayDate(b.status_date)})` : ""}
                    {b.introduced_date ? ` · introduced ${dayDate(b.introduced_date)}` : ""}
                  </div>
                </li>
              );
            })}
          </ul>
          {bills.sponsoredTotal > bills.sponsored.length ? (
            <p className="note">The {SPONSORED_SHOWN} newest are shown.</p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

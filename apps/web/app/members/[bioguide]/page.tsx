import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { MemberPhoto } from "@/components/MemberPhoto";
import { Stamp } from "@/components/Stamp";
import { memberPhotoUrl, photoCreditLine } from "@/lib/member-photo";
import { committeeHref, memberSeats, noSeatsReason, seatText, type Seat } from "@/lib/committee-view";
import { getMemberCommittees, type MemberCommittees } from "@/lib/committees";
import { congressChoices, currentCongress, pickCongress } from "@/lib/congress";
import { affiliationOn, billPath, parseBillId, shortTitle, stageText } from "@/lib/bill-view";
import { easternToday } from "@/lib/feed-view";
import { billLabel, chamberName, dayDate, fullTextBeyond, mediumDate, ordinal, shortDate } from "@/lib/format";
import { FullTitle } from "@/components/FullTitle";
import {
  affiliationDay,
  caucusLabel,
  count,
  memberHeadline,
  memberHref,
  memberStatBlocks,
  missedNote,
  percent,
  pickNominations,
  statsBelongTo,
  type StatBlock,
} from "@/lib/member-stats";
import { getMemberBills, getMemberSimilarity, getMemberStats, SPONSORED_SHOWN, type DefectionVote, type MemberBills, type MemberStats } from "@/lib/members";
import { agreementText, MIN_SHARED_VOTES, similarityBlocks, type SimilarEntry, type SimilarityBlock } from "@/lib/member-similarity";
import { ResultMark } from "@/components/ResultMark";
import { groupName, POSITION_LABEL, voteOutcome } from "@/lib/vote-math";
import { billTitles, type BillTitles, getMember, lastSynced, MEMBER_VOTES_SHOWN } from "@/lib/votes";
import { RecordIds } from "@/components/RecordIds";
import { JumpLinks } from "@/components/JumpLinks";
import { ShowMoreList, SHOWN_FIRST } from "@/components/ShowMore";
import { VoteName } from "@/components/VoteName";
import { JsonLd } from "@/components/JsonLd";
import { breadcrumbLd, memberDescription, personLd } from "@/lib/page-meta";
import { pageMetadata, siteUrl } from "@/lib/site";

type Params = Promise<{ bioguide: string }>;
type Search = Promise<Record<string, string | string[] | undefined>>;
const BIOGUIDE = /^[A-Z]\d{6}$/;
const POS_CLASS = { yea: "y", nay: "n", present: "v", not_voting: "v" } as const;

export async function generateMetadata({ params, searchParams }: { params: Params; searchParams: Search }): Promise<Metadata> {
  const { bioguide } = await params;
  if (!BIOGUIDE.test(bioguide)) return { title: "Member" };
  const data = await getMember(bioguide);
  if (!data) return { title: "Member" };
  return pageMetadata({
    title: data.member.full_name,
    description: memberDescription(data.member, new Date().toISOString().slice(0, 10)),
    path: `/members/${bioguide}`,
    query: await searchParams,
  });
}

export default async function MemberPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  const { bioguide } = await params;
  if (!BIOGUIDE.test(bioguide)) notFound();
  const query = await searchParams;
  const includeNominations = pickNominations(query.nominations);
  const now = new Date();
  const latest = currentCongress(now);
  const choices = congressChoices(now);
  const congress = pickCongress(query.congress, now);
  // The address keeps the Congress only when it isn't the current one.
  const shownCongress = congress === latest ? null : congress;
  const [data, synced] = await Promise.all([getMember(bioguide), lastSynced()]);
  if (data === undefined) return <p className="note">The database isn&apos;t connected yet.</p>;
  if (data === null) notFound();
  const { member, votes } = data;
  const [stats, bills, committees, similarity] = await Promise.all([
    getMemberStats(bioguide, votes.map((v) => v.vote.id), includeNominations),
    getMemberBills(bioguide),
    getMemberCommittees(bioguide, congress),
    getMemberSimilarity(bioguide),
  ]);
  const voteBills = await billTitles([...votes.map((v) => v.vote.bill_id), ...(stats?.state === "ok" ? stats.latest.map((d) => d.vote?.bill_id) : [])]);
  const headline = memberHeadline(member, now.toISOString().slice(0, 10));
  const place = headline ? `${headline.role} for ${headline.place}` : "";
  const party = headline ? (headline.party === "Independent" && headline.caucus ? `Independent, caucuses with the ${headline.caucus}s*` : headline.party) : "";
  const marked = stats?.state === "ok" ? stats.marked : new Map();
  const hasNominations = stats?.state === "ok" && stats.unity.some((r) => r.nomination);

  const site = siteUrl();
  const statsShown = !!stats && (stats.state === "not_ready" || memberStatBlocks(stats.unity, stats.missed, includeNominations, member).length > 0);
  const simBlocks =
    similarity?.state === "ok"
      ? similarityBlocks({ rows: similarity.rows, missed: stats?.state === "ok" ? stats.missed : [], includeNominations, member, others: similarity.others })
      : [];
  const similarityShown = similarity?.state === "not_ready" || simBlocks.length > 0;
  const allVotes = query.votes === "all";
  // Same rule as ShowMoreList: a list only a couple longer than the first ten is shown whole.
  const votesShown = allVotes || votes.length <= SHOWN_FIRST + 2 ? votes : votes.slice(0, SHOWN_FIRST);
  const jump = [
    ...(statsShown ? [{ href: "#unity", label: "Party unity" }] : []),
    ...(similarityShown ? [{ href: "#similarity", label: "Who they vote with" }] : []),
    ...(committees ? [{ href: "#committees", label: "Committees" }] : []),
    ...(bills ? [{ href: "#bills", label: "Bills" }] : []),
    { href: "#recent-votes", label: "Recent votes" },
  ];
  return (
    <>
      <JsonLd
        data={[
          personLd(site, member),
          breadcrumbLd(site, [
            { name: "Home", path: "/" },
            { name: "Members", path: "/members" },
            { name: member.full_name, path: `/members/${member.bioguide_id}` },
          ]),
        ]}
      />
      <Stamp what="Votes" at={synced} />
      <div className="mhead">
        <MemberPhoto url={member.depiction_url} first={member.first_name} last={member.last_name} size="lg" eager />
        <div>
          <h1>{member.full_name}</h1>
          <p className="lede">
            {[party, place].filter(Boolean).join(" · ")}
            {headline?.endedOn ? ` · Term ended ${shortDate(headline.endedOn + "T12:00:00Z")}, ${headline.endedOn.slice(0, 4)}` : null}
          </p>
        </div>
      </div>
      <p className="note">
        <a href={`https://bioguide.congress.gov/search/bio/${member.bioguide_id}`}>Biographical Directory</a>
        {memberPhotoUrl(member.depiction_url) ? <span className="credit"> · {photoCreditLine(member.depiction_credit)}</span> : null}
      </p>
      <RecordIds items={[{ label: "Bioguide ID", value: member.bioguide_id }]} />

      <JumpLinks links={jump} />

      <Statistics stats={stats} bioguide={bioguide} includeNominations={includeNominations} member={member} congress={shownCongress} voteBills={voteBills} />

      {similarityShown ? (
        <SimilaritySection
          notReady={similarity?.state === "not_ready"}
          blocks={simBlocks}
          includeNominations={includeNominations}
          hasNominations={hasNominations}
          lastName={member.last_name}
        />
      ) : null}

      <CommitteesSection
        data={committees}
        member={member}
        congress={congress}
        choices={choices}
        latest={latest}
        href={(c) => `${memberHref(bioguide, includeNominations, c === latest ? null : c)}#committees`}
      />

      <BillsSection bills={bills} />

      <section className="sec" id="recent-votes">
        <h2>Recent votes</h2>
        {votes.length === 0 ? (
          <p className="note">No roll call votes on record yet.</p>
        ) : (
          <>
            {votesShown.some((mv) => marked.has(mv.vote.id)) ? (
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
                    <th>Vote result</th>
                  </tr>
                </thead>
                <tbody>
                  {votesShown.map((mv) => (
                    <tr key={mv.vote.id}>
                      <td data-l="Date" style={{ whiteSpace: "nowrap" }}>
                        <span>
                          {shortDate(mv.vote.voted_at)}
                          <br />
                          <span className="note">
                            {chamberName(mv.vote.chamber)} roll call {mv.vote.roll_number}
                          </span>
                        </span>
                      </td>
                      <td data-l="" className="l">
                        <VoteName v={mv.vote} bills={voteBills} />
                        {mv.vote.nomination_ref ? <div className="note">Nomination</div> : null}
                      </td>
                      <td data-l={member.last_name}>
                        <div>
                          <span className={`pos ${POS_CLASS[mv.position]}`}>{POSITION_LABEL[mv.position]}</span>
                          {mv.party_at_vote !== mv.caucus_at_vote ? <div className="note">counted with {groupName(mv.caucus_at_vote)}</div> : null}
                          {marked.has(mv.vote.id) ? (
                            <div className="note">
                              <span className="pos n">Against party</span>
                            </div>
                          ) : null}
                        </div>
                      </td>
                      <td data-l="Vote result" style={{ whiteSpace: "nowrap" }}>
                        <span>
                          <ResultMark outcome={voteOutcome(mv.vote.result)} />
                          {mv.vote.result}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {votes.length > votesShown.length ? (
              <p className="note">
                <Link href={`${withParam(memberHref(bioguide, includeNominations, shownCongress), "votes", "all")}#recent-votes`}>
                  Show all {votes.length} recent votes
                </Link>
              </p>
            ) : allVotes && votes.length > SHOWN_FIRST + 2 ? (
              <p className="note">
                {votes.length >= MEMBER_VOTES_SHOWN ? `The ${votes.length} newest are shown.` : `All ${votes.length} are shown.`}{" "}
                <Link href={`${memberHref(bioguide, includeNominations, shownCongress)}#recent-votes`}>Show fewer</Link>
              </p>
            ) : null}
          </>
        )}
      </section>
    </>
  );
}

/** `href` with one more query parameter. */
function withParam(href: string, key: string, value: string): string {
  return `${href}${href.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`;
}

function Statistics({
  stats,
  bioguide,
  includeNominations,
  member,
  congress,
  voteBills,
}: {
  stats: MemberStats | { state: "not_ready" } | null;
  voteBills: BillTitles;
  bioguide: string;
  includeNominations: boolean;
  member: NonNullable<Awaited<ReturnType<typeof getMember>>>["member"];
  /** The committees section's Congress when it isn't the current one, kept in the switch's links. */
  congress: number | null;
}) {
  if (!stats) return null;
  if (stats.state === "not_ready") {
    return (
      <section className="sec" id="unity">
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
    <section className="sec" id="unity">
      <h2>Party unity and missed votes</h2>
      {switchShown ? (
        <>
          <div className="chips" role="group" aria-label="Senate nomination votes" style={{ marginTop: 10 }}>
            <Link className="chip" href={memberHref(bioguide, false, congress)} data-on={!includeNominations || undefined} aria-current={!includeNominations ? "true" : undefined}>
              Leave out nomination votes
            </Link>
            <Link className="chip" href={memberHref(bioguide, true, congress)} data-on={includeNominations || undefined} aria-current={includeNominations ? "true" : undefined}>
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
      <LatestAgainst latest={stats.latest.filter((d) => statsBelongTo(member, d.congress))} nominationsLeftOut={!includeNominations && switchShown} voteBills={voteBills} />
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

function LatestAgainst({ latest, nominationsLeftOut, voteBills }: { latest: DefectionVote[]; nominationsLeftOut: boolean; voteBills: BillTitles }) {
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
            {d.vote ? <VoteName v={d.vote} bills={voteBills} /> : <Link href={`/votes/${d.vote_id}`}>{d.vote_id}</Link>}
            {d.nomination ? <div className="note">Nomination</div> : null}
            <div className="note">
              {mediumDate(d.voted_at)}, {chamberName(d.chamber)}: voted {POSITION_LABEL[d.position].toLowerCase()}; most {caucusLabel(d.caucus, d.party_at_vote !== d.caucus)} voted{" "}
              {POSITION_LABEL[d.party_side].toLowerCase()}.
            </div>
            {d.vote?.result ? (
              <div className="note">
                <ResultMark outcome={voteOutcome(d.vote.result)} />
                {d.vote.result}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SimilaritySection({
  notReady,
  blocks,
  includeNominations,
  hasNominations,
  lastName,
}: {
  notReady: boolean;
  blocks: SimilarityBlock[];
  includeNominations: boolean;
  /** Whether the member has nomination votes, so the switch in the party unity section applies here too. */
  hasNominations: boolean;
  lastName: string;
}) {
  if (notReady) {
    return (
      <section className="sec" id="similarity">
        <h2>Who they vote with</h2>
        <p className="note" role="status">
          These lists appear once the site&apos;s database update is applied and the next sync has run.
        </p>
      </section>
    );
  }
  const titled = blocks.length > 1;
  const starred = blocks.some((b) => [...b.most, ...b.least].some((e) => e.independent));
  return (
    <section className="sec" id="similarity">
      <h2>Who they vote with</h2>
      <p className="note">
        How often {lastName} and each member of the same chamber voted the same way, counting only roll calls where both voted yea or nay, among
        members who shared at least {MIN_SHARED_VOTES} such votes with them
        {hasNominations ? (includeNominations ? ". Senate nomination votes are counted" : ". Senate nomination votes are left out unless counted with the switch above") : ""}.{" "}
        <Link href="/methodology#vote-similarity">How it&apos;s worked out</Link>
      </p>
      {blocks.map((b) => (
        <SimilarityBlockView key={`${b.congress}-${b.chamber}`} b={b} titled={titled} includeNominations={includeNominations} />
      ))}
      {starred ? <p className="note">* Independent, counted with the party they caucus with.</p> : null}
    </section>
  );
}

function SimilarityBlockView({ b, titled, includeNominations }: { b: SimilarityBlock; titled: boolean; includeNominations: boolean }) {
  const where = `${ordinal(b.congress)} Congress, ${chamberName(b.chamber)}`;
  const peers = b.chamber === "senate" ? "senators" : "representatives";
  const ListHeading = titled ? "h4" : "h3";
  const list = (entries: SimilarEntry[]) => (
    <ol className="clist sim">
      {entries.map((e) => (
        <li key={e.bioguide_id}>
          <span>
            <Link href={memberHref(e.bioguide_id, includeNominations)}>{e.name}</Link> <span className="pp">{e.label}</span>
            <span className="note" style={{ display: "block" }}>
              {agreementText(e)}
            </span>
          </span>
          <b>{percent(e.rate)}</b>
        </li>
      ))}
    </ol>
  );
  return (
    <div style={{ marginTop: 18 }}>
      {titled ? <h3>{where}</h3> : <p className="note">{where}</p>}
      {b.compared === 0 ? (
        <p className="note">
          No other member shares at least {MIN_SHARED_VOTES} yea-or-nay votes with them, so there&apos;s no one to compare them with.
        </p>
      ) : (
        <>
          <div className="two" style={{ marginTop: 8 }}>
            <div>
              <ListHeading className="simh">Most often vote the same way</ListHeading>
              {list(b.most)}
            </div>
            <div>
              <ListHeading className="simh">Least often vote the same way</ListHeading>
              {b.least.length > 0 ? list(b.least) : <p className="note">Everyone they can be compared with is in the first list.</p>}
            </div>
          </div>
          <p className="note">Compared with {count(b.compared, `other ${peers.slice(0, -1)}`, `other ${peers}`)}.</p>
        </>
      )}
    </div>
  );
}

function BillsSection({ bills }: { bills: MemberBills | null }) {
  if (!bills) return null;
  if (bills.state === "not_ready") {
    return (
      <section className="sec" id="bills">
        <h2>Bills</h2>
        <p className="note">Bills appear once they&apos;ve loaded from Congress.gov.</p>
      </section>
    );
  }
  return (
    <section className="sec" id="bills">
      <h2>Bills</h2>
      <p className="note">
        Sponsor of {count(bills.sponsoredTotal, "bill or resolution", "bills and resolutions")} · cosponsor of{" "}
        {count(bills.cosponsored, "bill or resolution", "bills and resolutions")} on record.
      </p>
      {bills.sponsored.length > 0 ? (
        <>
          <ShowMoreList
            className="clist"
            capped={bills.sponsoredTotal > bills.sponsored.length}
            items={bills.sponsored.map((b) => {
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
                  {b.title ? <FullTitle full={fullTextBeyond([shortTitle(b.title, 140)], [{ text: b.title }])}>{shortTitle(b.title, 140)}</FullTitle> : null}
                  <div className="note">
                    {stageText(b.status_stage, b.status_detail)}
                    {b.status_date ? ` (${dayDate(b.status_date)})` : ""}
                    {b.introduced_date ? ` · introduced ${dayDate(b.introduced_date)}` : ""}
                  </div>
                </li>
              );
            })}
          />
          {bills.sponsoredTotal > bills.sponsored.length ? (
            <p className="note">The {SPONSORED_SHOWN} newest are shown.</p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

type Member = NonNullable<Awaited<ReturnType<typeof getMember>>>["member"];

const NOT_READY = "Committees appear after the next nightly sync.";

function CommitteesSection({
  data,
  member,
  congress,
  choices,
  latest,
  href,
}: {
  data: MemberCommittees | null;
  member: Member;
  congress: number;
  choices: number[];
  latest: number;
  /** The member page for another Congress's committees. */
  href: (congress: number) => string;
}) {
  if (!data) return null;
  const chips =
    choices.length > 1 ? (
      <div className="chips" role="group" aria-label="Congress" style={{ marginTop: 10 }}>
        {choices.map((c) => (
          <Link key={c} className="chip" href={href(c)} data-on={c === congress || undefined} aria-current={c === congress ? "true" : undefined}>
            {ordinal(c)} Congress
          </Link>
        ))}
      </div>
    ) : null;
  const wrap = (body: React.ReactNode) => (
    <section className="sec" id="committees" aria-labelledby="h-committees">
      <h2 id="h-committees">Committees</h2>
      {chips}
      {body}
    </section>
  );
  if (data.state === "not_ready" || data.committees.length === 0) {
    return wrap(
      <p className="note" role="status">
        {NOT_READY}
      </p>,
    );
  }
  const { snapshots } = data;
  if (!snapshots.latest) {
    return wrap(
      <p className="note" role="status">
        Rosters for the {ordinal(congress)} Congress aren&apos;t published yet; committee seats appear here once they are.
        {congress > 119 ? (
          <>
            {" "}
            The <Link href={href(congress - 1)}>{ordinal(congress - 1)} Congress&apos;s committees</Link> are still here.
          </>
        ) : null}
      </p>,
    );
  }
  const seats = memberSeats(data.stints, data.committees, snapshots.latest, snapshots.first);
  const link = (code: string, name: string, listed: boolean) => (listed ? <Link href={committeeHref(code, { congress }, latest)}>{name}</Link> : <>{name}</>);
  const chamberOn = (day: string) => {
    const t = member.terms.find((t) => t.start_date <= day && (t.end_date === null || day <= t.end_date)) ?? member.terms[0];
    return t?.chamber === "senate" ? "senate" : t?.chamber === "house" ? "house" : null;
  };
  const text = (s: Seat) => seatText(s, chamberOn(s.lastSeen));
  const all = [...seats.current.flatMap((g) => (g.seat ? [g.seat, ...g.subcommittees] : g.subcommittees)), ...seats.former];
  const exOfficio = all.some((s) => s.title === "ex_officio");
  const asOf = dayDate(snapshots.latest);

  const source = (
    <p className="note" style={{ marginTop: 14 }}>
      Rosters as of {asOf}, from the <a href="https://github.com/unitedstates/congress-legislators">congress-legislators</a> project.{" "}
      {snapshots.first ? <>Assignments recorded from {dayDate(snapshots.first)}; dates are when the site saw a change. </> : null}
      <Link href="/methodology#committee-history">How rosters are kept</Link>
    </p>
  );

  if (all.length === 0) {
    const why = noSeatsReason(member.terms, congress, snapshots.first);
    return wrap(
      <>
        <p>
          {why.kind === "not_in_congress"
            ? `The site's member records hold no ${ordinal(congress)} Congress term for ${member.full_name}, so no committee seats are shown.`
            : why.kind === "left_before_records"
              ? `No committee seats on record for the ${ordinal(congress)} Congress.`
              : `No committee seats in the ${ordinal(congress)} Congress: ${member.last_name} isn't on any committee's roster as of ${asOf}.`}
        </p>
        {why.kind === "left_before_records" ? (
          <p className="note">
            They left the {why.chamber === "senate" ? "Senate" : "House"} on {dayDate(why.ended)}, before the site began recording assignments on{" "}
            {dayDate(snapshots.first!)}, so their seats this Congress aren&apos;t known.
          </p>
        ) : why.kind === "new_member" ? (
          <p className="note">
            They took office on {dayDate(why.started)}, during the Congress; a new member appears here once a committee&apos;s roster lists them.
          </p>
        ) : why.kind === "none" ? (
          <p className="note">
            This reflects the congress-legislators rosters only, the site&apos;s one source for committee seats; a seat they don&apos;t list
            isn&apos;t shown.
          </p>
        ) : null}
        {why.kind !== "not_in_congress" ? source : null}
      </>,
    );
  }

  return wrap(
    <>
      {seats.current.length > 0 ? (
        <ul className="clist">
          {seats.current.map((g) => (
            <li key={g.code}>
              <div>
                <b>{link(g.code, g.name, g.listed)}</b>
                {g.chamber === "joint" ? <span className="pp"> · Joint committee</span> : null}
              </div>
              <div className="note">
                {g.seat ? (
                  <>
                    {text(g.seat)}
                    {g.seat.since ? ` · seen from ${dayDate(g.seat.since)}` : ""}
                  </>
                ) : (
                  `Not on the full committee itself, only on ${g.subcommittees.length === 1 ? "its subcommittee" : "subcommittees"} below`
                )}
              </div>
              {g.subcommittees.length > 0 ? (
                <ul className="clist" style={{ marginLeft: 16 }}>
                  {g.subcommittees.map((s) => (
                    <li key={s.code}>
                      {link(s.code, s.name, s.listed)}
                      <div className="note">
                        {text(s)}
                        {s.since ? ` · seen from ${dayDate(s.since)}` : ""}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p>No committee seats as of {asOf}.</p>
      )}
      {seats.former.length > 0 ? (
        <div style={{ marginTop: 22 }}>
          <h3>Seen earlier this Congress</h3>
          <ul className="clist">
            {seats.former.map((s) => (
              <li key={`${s.code}-${s.firstSeen}`}>
                {link(s.code, s.name, s.listed)}
                {s.parent ? <span className="note"> · subcommittee of {s.parent.name}</span> : null}
                <div className="note">
                  {text(s)} · {s.firstSeen === s.lastSeen ? `seen on ${dayDate(s.firstSeen)}` : `seen from ${dayDate(s.firstSeen)} until ${dayDate(s.lastSeen)}`}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {exOfficio ? (
        <p className="note" style={{ marginTop: 14 }}>
          Ex officio: a seat held because of another post, such as a committee&apos;s chair or ranking member sitting on its subcommittees, or a party
          leader on an Intelligence committee. The committee pages list these seats last and leave them out of the party split.
        </p>
      ) : null}
      {data.capped ? <p className="note">Only part of the rosters could be read; some seats may be missing.</p> : null}
      {source}
    </>,
  );
}

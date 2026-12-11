import type { Metadata } from "next";
import Link from "next/link";
import { JumpLinks } from "@/components/JumpLinks";
import { Stamp } from "@/components/Stamp";
import { TallyBar, TallyKey } from "@/components/TallyBar";
import { congressChoices, currentCongress } from "@/lib/congress";
import { listDescription } from "@/lib/page-meta";
import { pageMetadata } from "@/lib/site";
import { chamberName, mediumDate, ordinal } from "@/lib/format";
import { loadParties, type ChamberStats, type MemberInfo, type VoteInfo } from "@/lib/party-stats";
import {
  againstCount,
  caucusList,
  CHAMBERS,
  leaderParty,
  memberTag,
  partiesHref,
  partiesParams,
  partyHeading,
  partyUnity,
  pct,
  sidesTallies,
  termIn,
  voteKinds,
  type Chamber,
  type PartiesParams,
  type SidesRow,
  type SummaryRow,
  type UnityRow,
} from "@/lib/party-view";
import { ResultMark } from "@/components/ResultMark";
import { groupColor, POSITION_LABEL, voteOutcome } from "@/lib/vote-math";
import { billTitles, type BillTitles, lastSynced } from "@/lib/votes";
import { VoteName } from "@/components/VoteName";

type Search = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  // The bare list is canonical; a filtered, sorted, searched or later page is noindex, follow.
  return pageMetadata({ title: "Parties", description: listDescription("parties", currentCongress(new Date())), path: "/parties", query: await searchParams });
}

export default async function PartiesPage({ searchParams }: { searchParams: Search }) {
  const now = new Date();
  const p = partiesParams(await searchParams, now);
  const latest = currentCongress(now);
  const [data, synced] = await Promise.all([loadParties(p.congress, p.nominations), lastSynced()]);
  const bills: BillTitles = data && data.state !== "not_ready" ? await billTitles([...data.votes.values()].map((v) => v.bill_id)) : { names: new Map(), titles: new Map() };
  const href = (change: Partial<PartiesParams>) => partiesHref({ ...p, ...change }, now);
  const chip = (label: string, change: Partial<PartiesParams>, on: boolean) => (
    <Link key={label} className="chip" href={href(change)} data-on={on || undefined} aria-current={on ? "true" : undefined}>
      {label}
    </Link>
  );

  return (
    <>
      <Stamp what="Votes" at={synced} />
      <h1>Parties</h1>
      <p className="lede">
        How often Democrats and Republicans took opposite sides on roll calls in the {ordinal(p.congress)} Congress, how often they voted
        together, and who most often voted against their own party. Each term is explained on the{" "}
        <Link href="/methodology#party-statistics">methodology page</Link>.
      </p>
      <div className="controls" style={{ margin: "18px 0" }}>
        {congressChoices(now).length > 1 ? (
          <div className="chips" role="group" aria-label="Congress">
            {congressChoices(now).map((c) => chip(`${ordinal(c)} Congress`, { congress: c }, c === p.congress))}
          </div>
        ) : null}
        <div className="chips" role="group" aria-label="Senate nomination votes">
          {chip("Leave out nominations", { nominations: false }, !p.nominations)}
          {chip("Count nominations", { nominations: true }, p.nominations)}
        </div>
      </div>
      <p className="note">
        {p.nominations
          ? "Senate votes on nominations are counted."
          : "Senate votes on nominations are left out, since many are held along party lines."}{" "}
        <Link href="/methodology#nominations">Why</Link>
      </p>

      {!data ? (
        <p className="note">This information isn&apos;t available right now. Try again in a few minutes.</p>
      ) : data.state === "not_ready" ? (
        <p className="note">Party statistics aren&apos;t available yet. They appear once they&apos;ve been worked out from the stored votes.</p>
      ) : (
        <>
          <JumpLinks links={CHAMBERS.map((c) => ({ href: `#${c}`, label: chamberName(c) }))} />
          {CHAMBERS.map((chamber) => (
          <ChamberSection
            key={chamber}
            chamber={chamber}
            p={p}
            summary={data.summary}
            unity={data.unity}
            stats={data.chambers[chamber]}
            votes={data.votes}
            bills={bills}
            members={data.members}
            earlier={p.congress === latest && congressChoices(now).includes(p.congress - 1) ? href({ congress: p.congress - 1 }) : null}
            countNominations={href({ nominations: true })}
          />
          ))}
        </>
      )}
    </>
  );
}

function ChamberSection(props: {
  chamber: Chamber;
  p: PartiesParams;
  summary: SummaryRow[];
  unity: UnityRow[];
  stats: ChamberStats;
  votes: Map<string, VoteInfo>;
  bills: BillTitles;
  members: Map<string, MemberInfo>;
  earlier: string | null;
  countNominations: string;
}) {
  const { chamber, p, stats, votes, members } = props;
  const kinds = voteKinds(props.summary, chamber, p.nominations);
  const parties = partyUnity(props.unity, chamber, p.nominations);
  const starred = new Map(parties.map((u) => [u.caucus, u.independents]));
  const name = chamberName(chamber);

  return (
    <section className="sec" id={chamber} aria-labelledby={`${chamber}-h`}>
      <h2 id={`${chamber}-h`} style={{ fontSize: 28 }}>
        {name}
      </h2>
      {kinds.rollCalls === 0 ? (
        <p className="note">
          {kinds.nominationsLeftOut > 0 ? (
            <>
              The only {name} roll calls so far in the {ordinal(p.congress)} Congress are nomination votes.{" "}
              <Link href={props.countNominations}>Count them</Link>.
            </>
          ) : (
            <>No {name} roll calls in the {ordinal(p.congress)} Congress yet.</>
          )}
          {props.earlier ? (
            <>
              {" "}
              <Link href={props.earlier}>See the {ordinal(p.congress - 1)} Congress</Link>.
            </>
          ) : null}
        </p>
      ) : (
        <>
          <div className="figs">
            <div>
              <b>{pct(kinds.partyUnity, kinds.rollCalls)}</b>
              <span>
                <Link href="/methodology#party-unity">Party unity votes</Link>: {kinds.partyUnity.toLocaleString("en-US")}
              </span>
            </div>
            <div>
              <b>{pct(kinds.bipartisan, kinds.rollCalls)}</b>
              <span>
                <Link href="/methodology#bipartisan">Bipartisan votes</Link>: {kinds.bipartisan.toLocaleString("en-US")}
              </span>
            </div>
            <div>
              <b>{pct(kinds.neither, kinds.rollCalls) || "0%"}</b>
              <span>
                <Link href="/methodology#neither">Neither</Link>: {kinds.neither.toLocaleString("en-US")}
              </span>
            </div>
            <div>
              <b>{kinds.rollCalls.toLocaleString("en-US")}</b>
              <span>Roll calls counted</span>
            </div>
          </div>
          <div className="pbar" aria-hidden="true" style={{ maxWidth: 640 }}>
            <i style={{ flex: kinds.partyUnity, background: "var(--ink)" }} />
            <i style={{ flex: kinds.bipartisan, background: "var(--teal)" }} />
            <i style={{ flex: kinds.neither, background: "var(--nv)" }} />
          </div>
          <p className="note">
            Dark: party unity. Teal: bipartisan. Grey: neither.
            {kinds.nominationsLeftOut > 0 ? (
              <>
                {" "}
                {kinds.nominationsLeftOut.toLocaleString("en-US")} nomination {kinds.nominationsLeftOut === 1 ? "vote is" : "votes are"} left out.{" "}
                <Link href={props.countNominations}>Count them</Link>.
              </>
            ) : null}
          </p>

          <h3 style={{ marginTop: 28 }}>How often each party stuck together</h3>
          <p className="note" style={{ marginTop: 0 }}>
            On party unity votes, the share of all of a party&apos;s yeas and nays that went with most of the party.{" "}
            <Link href="/methodology#unity-score">How it&apos;s counted</Link>
          </p>
          {parties.length === 0 ? (
            <p className="note">No party unity votes yet.</p>
          ) : (
            <div className="scroll">
              <table style={{ maxWidth: 720 }}>
                <thead>
                  <tr>
                    <th>Party</th>
                    <th>Unity</th>
                    <th>With the party</th>
                    <th>Against</th>
                    <th>{chamber === "senate" ? "Senators" : "Members"}</th>
                  </tr>
                </thead>
                <tbody>
                  {parties.map((u) => (
                    <tr key={u.caucus}>
                      <td>
                        <span className="sw8" style={{ background: groupColor(u.caucus), marginRight: 8 }} />
                        {partyHeading(u.caucus, u.independents)}
                      </td>
                      <td>
                        <b>{pct(u.withParty, u.withParty + u.against, 1)}</b>
                      </td>
                      <td>{u.withParty.toLocaleString("en-US")}</td>
                      <td>{u.against.toLocaleString("en-US")}</td>
                      <td>{u.members}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {parties.length > 0 ? (
            <p className="note">
              {parties.some((u) => u.independents) ? "* Counts independents who caucus with the party. " : ""}
              {chamber === "senate" ? "Senators" : "Members"} counts everyone recorded on a party unity vote this Congress, including
              members who left or joined mid-term, so the total can be more than the number of seats.
            </p>
          ) : null}

          <div className="two" style={{ marginTop: 28 }}>
            <RecentVotes
              title="Latest party unity votes"
              term="/methodology#party-unity"
              rows={stats.recentUnity}
              votes={votes}
              bills={props.bills}
              starred={starred}
              empty="No party unity votes yet."
            />
            <RecentVotes
              title="Latest bipartisan votes"
              term="/methodology#bipartisan"
              rows={stats.recentBipartisan}
              votes={votes}
              bills={props.bills}
              starred={starred}
              empty="No bipartisan votes yet."
            />
          </div>

          <div className="two sec">
            <section>
              <h3>Most often voted against their party</h3>
              <p className="note" style={{ marginTop: 0 }}>
                Yeas and nays against most of their own party, counted on party unity votes only.{" "}
                <Link href="/methodology#against-party">How it&apos;s counted</Link>
              </p>
              {stats.leaders.length === 0 ? (
                <p className="note">Nobody has voted against their party on a party unity vote yet.</p>
              ) : (
                <div className="scroll">
                  <table>
                    <thead>
                      <tr>
                        <th className="l">{chamber === "senate" ? "Senator" : "Representative"}</th>
                        <th>Against</th>
                        <th>Of</th>
                        <th>Share</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.leaders.map((l) => {
                        const m = members.get(l.bioguide_id);
                        const term = m ? termIn(m.terms, chamber, p.congress) : undefined;
                        return (
                          <tr key={l.bioguide_id}>
                            <td className="l">
                              <Link href={`/members/${l.bioguide_id}`}>{m ? `${m.first_name} ${m.last_name}` : l.bioguide_id}</Link>{" "}
                              <span className="note">
                                {memberTag(leaderParty(term, l), l.caucus, term?.state)}
                                {l.caucuses.length > 1 ? `; counted with ${caucusList(l.caucuses)}` : ""}
                              </span>
                            </td>
                            <td>
                              <b>{l.against.toLocaleString("en-US")}</b>
                            </td>
                            <td>{l.cast.toLocaleString("en-US")}</td>
                            <td>{pct(l.against, l.cast)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  <p className="note">&ldquo;Of&rdquo;: the yeas and nays they cast on party unity votes.</p>
                </div>
              )}
            </section>
            <section>
              <h3>Latest votes against the party</h3>
              <p className="note" style={{ marginTop: 0 }}>
                {chamber === "senate" ? "Senators" : "Representatives"} who voted against most of their party on the latest party unity
                votes where anyone did.
              </p>
              {stats.defections.length === 0 ? (
                <p className="note">None yet.</p>
              ) : (
                stats.defections.map((g) => {
                  const { sides } = g;
                  const v = votes.get(sides.vote_id);
                  const shown = g.rows;
                  // The count comes from the roll call's party totals; only the first names are read.
                  const more = Math.max(0, againstCount(sides) - shown.length);
                  return (
                    <div key={sides.vote_id} className="billrow">
                      <div className="bmeta" style={{ marginTop: 0 }}>
                        <span>
                          {mediumDate(sides.voted_at)} · Roll call {sides.roll_number}
                        </span>
                      </div>
                      <VoteName className="ttl" v={v ?? { id: sides.vote_id, title: null, question: null, bill_id: null, roll_number: sides.roll_number }} bills={props.bills} />
                      <p style={{ margin: "4px 0 0", fontSize: 15 }}>
                        {shown.map((r, i) => {
                          const m = members.get(r.bioguide_id);
                          const state = m ? termIn(m.terms, chamber, p.congress)?.state : undefined;
                          return (
                            <span key={r.bioguide_id}>
                              {i > 0 ? ", " : null}
                              <Link href={`/members/${r.bioguide_id}`}>{m ? `${m.first_name} ${m.last_name}` : r.bioguide_id}</Link>{" "}
                              <span className="note">
                                ({memberTag(r.party_at_vote, r.caucus, state)}, {POSITION_LABEL[r.position].toLowerCase()})
                              </span>
                            </span>
                          );
                        })}
                        {more > 0 ? (
                          <>
                            {" "}
                            <Link href={`/votes/${sides.vote_id}`}>and {more} more</Link>
                          </>
                        ) : null}
                      </p>
                    </div>
                  );
                })
              )}
            </section>
          </div>
        </>
      )}
    </section>
  );
}

function RecentVotes(props: {
  title: string;
  term: string;
  rows: SidesRow[];
  votes: Map<string, VoteInfo>;
  bills: BillTitles;
  starred: Map<string, boolean>;
  empty: string;
}) {
  const star = (c: "D" | "R") => (props.starred.get(c) ? "*" : "");
  return (
    <section>
      <h3>
        <Link href={props.term} style={{ textDecoration: "none" }}>
          {props.title}
        </Link>
      </h3>
      {props.rows.length === 0 ? (
        <p className="note">{props.empty}</p>
      ) : (
        <>
          <TallyKey pass={false} />
          {props.rows.map((s) => {
          const v = props.votes.get(s.vote_id);
          return (
            <div key={s.vote_id} className="billrow" style={{ padding: "12px 0" }}>
              <div className="bmeta" style={{ marginTop: 0 }}>
                <span>
                  {mediumDate(s.voted_at)} · Roll call {s.roll_number}
                </span>
                {s.nomination ? <span>Nomination</span> : null}
                {v?.result ? (
                  <span>
                    <ResultMark outcome={voteOutcome(v.result)} />
                    {v.result}
                  </span>
                ) : null}
              </div>
              <VoteName className="ttl" v={v ?? { id: s.vote_id, title: null, question: null, bill_id: null, roll_number: s.roll_number }} bills={props.bills} />
              <TallyBar groups={sidesTallies(s)} />
              <div className="note">
                Dem.{star("D")} {s.d_yea}–{s.d_nay} · Rep.{star("R")} {s.r_yea}–{s.r_nay}
                {s.other_yea + s.other_nay > 0 ? ` · Ind. ${s.other_yea}–${s.other_nay}` : ""} (yea–nay)
              </div>
            </div>
          );
        })}
        </>
      )}
    </section>
  );
}

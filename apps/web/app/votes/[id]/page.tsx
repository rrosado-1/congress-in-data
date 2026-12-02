import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Roster, type RosterMember } from "@/components/Roster";
import { Stamp } from "@/components/Stamp";
import { billLabel, billUrl, chamberName, longDateTime, ordinal, voteTitle } from "@/lib/format";
import {
  alignment,
  breakdownText,
  brokeWithGroup,
  candidateRows,
  electionWinner,
  groupColor,
  groupLabel,
  groupName,
  memberLabel,
  POSITION_LABEL,
  REQUIRED_TEXT,
  sortGroups,
  tallyOf,
  type PartyTally,
} from "@/lib/vote-math";
import { getVote, isElection, lastSynced, type CandidateChoice, type MemberPosition, type VoteRow } from "@/lib/votes";

type Params = Promise<{ id: string }>;

const VOTE_ID = /^[hs]-\d{1,3}-\d-\d{1,4}$/;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { id } = await params;
  if (!VOTE_ID.test(id)) return { title: "Vote" };
  const detail = await getVote(id);
  if (!detail) return { title: "Vote" };
  const v = detail.vote;
  return { title: `${chamberName(v.chamber)} roll call ${v.roll_number}: ${voteTitle(v)}` };
}

function groupsOf(positions: MemberPosition[]): PartyTally[] {
  const by = new Map<string, MemberPosition[]>();
  for (const p of positions) by.set(p.caucus_at_vote, [...(by.get(p.caucus_at_vote) ?? []), p]);
  return sortGroups(
    [...by].map(([caucus, ms]) => ({
      caucus,
      ...tallyOf(ms.map((m) => m.position)),
      independents: ms.filter((m) => m.party_at_vote !== caucus).length,
    })),
  );
}

const BROKE_SHOWN = 25;
const ORDER = { yea: 0, nay: 1, present: 2, not_voting: 3 } as const;
const DOT = { yea: "y", nay: "n", present: "p", not_voting: "v" } as const;
const POS_CLASS = { yea: "y", nay: "n", present: "v", not_voting: "v" } as const;

export default async function VotePage({ params }: { params: Params }) {
  const { id } = await params;
  if (!VOTE_ID.test(id)) notFound();
  const [detail, synced] = await Promise.all([getVote(id), lastSynced()]);
  if (detail === undefined) return <p className="note">The database isn&apos;t connected yet.</p>;
  if (detail === null) notFound();
  if (isElection(detail.vote)) return <ElectionPage vote={detail.vote} choices={detail.choices} synced={synced} />;

  const { vote: v, positions } = detail;
  const groups = groupsOf(positions);
  const byCaucus = new Map(groups.map((g) => [g.caucus, g]));
  const total = tallyOf(positions.map((p) => p.position));
  const official = v.official_totals ?? total;
  const align = alignment(groups);
  const d = byCaucus.get("D");
  const r = byCaucus.get("R");
  const sideWord = (g: PartyTally | undefined) => (g && g.yea > g.nay ? "yea" : "nay");
  const broke = positions.filter((p) => brokeWithGroup(p.position, byCaucus.get(p.caucus_at_vote))).sort((a, b) => a.last_name.localeCompare(b.last_name));
  const roster: RosterMember[] = positions.map((p) => ({
    id: p.bioguide_id,
    name: `${p.last_name}, ${p.first_name}`,
    label: memberLabel(p.party_at_vote, p.caucus_at_vote, p.state_at_vote),
    state: p.state_at_vote,
    position: p.position,
  }));
  const isSenate = v.chamber === "senate";
  const dotSize = isSenate ? 14 : 8;
  const bill = v.bill_id ? billUrl(v.bill_id) : null;

  return (
    <>
      <div className="crumbs">
        <span>
          {chamberName(v.chamber)} · Roll call {v.roll_number}
        </span>
        <span>
          {ordinal(v.congress)} Congress, {ordinal(v.session)} session
        </span>
        <span>{longDateTime(v.voted_at)}</span>
      </div>
      <div className="tags">
        {v.nomination_ref ? <span className="nomt">Nomination</span> : null}
        {align === "unity" ? <span>Party unity vote</span> : align === "bipartisan" ? <span>Bipartisan</span> : null}
      </div>
      <h1 style={{ maxWidth: "30ch" }}>{voteTitle(v)}</h1>
      <p className="lede">
        {v.question}
        {v.amendment_ref ? ` · Amendment ${v.amendment_ref}` : null}
        {v.bill_id ? (
          <>
            {" · "}
            {bill ? <a href={bill}>{billLabel(v.bill_id)}</a> : billLabel(v.bill_id)}
          </>
        ) : null}
        {v.nomination_ref && v.nomination_ref.split(", ").length <= 3 ? ` · ${v.nomination_ref}` : null}
        {v.nomination_ref && v.nomination_ref.split(", ").length > 3 ? ` · ${v.nomination_ref.split(", ").length} nominations en bloc` : null}
      </p>

      <div className="vgrid">
        <div>
          <div className="result">
            <div className="word">{v.result}</div>
            <div className="big">
              {official.yea}–{official.nay}
            </div>
            <p className="note">
              Yea–nay.
              {v.majority_required ? ` Required: ${REQUIRED_TEXT[v.majority_required] ?? v.majority_required}.` : null}
              {official.present ? ` ${official.present} answered present.` : null}
              {v.tie_breaker?.vote ? ` Tie broken by the ${v.tie_breaker.by_whom ?? "Vice President"}, voting ${v.tie_breaker.vote.toLowerCase()}.` : null}
            </p>
            <p style={{ margin: "14px 0 0" }}>
              {align === "unity" ? (
                <>
                  <b>Party unity vote.</b> Most Democrats* voted {sideWord(d)} and most Republicans voted {sideWord(r)}.
                </>
              ) : align === "bipartisan" ? (
                <>
                  <b>Bipartisan.</b> Most of both parties voted {sideWord(d)}.
                </>
              ) : (
                "Neither party had a clear side."
              )}{" "}
              <Link href="/methodology">Definitions</Link>
            </p>
          </div>
          <div className="scroll" style={{ marginTop: 22 }}>
            <table>
              <thead>
                <tr>
                  <th>Party</th>
                  <th>Yea</th>
                  <th>Nay</th>
                  <th>Present</th>
                  <th>Not voting</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => (
                  <tr key={g.caucus}>
                    <td>{groupLabel(g)}</td>
                    <td>{g.yea}</td>
                    <td>{g.nay}</td>
                    <td>{g.present}</td>
                    <td>{g.not_voting}</td>
                  </tr>
                ))}
                <tr>
                  <td>
                    <b>Total</b>
                  </td>
                  <td>
                    <b>{official.yea}</b>
                  </td>
                  <td>
                    <b>{official.nay}</b>
                  </td>
                  <td>
                    <b>{official.present}</b>
                  </td>
                  <td>
                    <b>{official.not_voting}</b>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="note" style={{ marginTop: 14 }}>
            Official record: <a href={v.source_url}>{isSenate ? "senate.gov roll call" : "House Clerk roll call"}</a>
          </p>
          <p style={{ margin: "6px 0 0" }}>
            <Stamp what={`${chamberName(v.chamber)} votes`} at={synced} />
          </p>
        </div>
        <div>
          <h2>How each {isSenate ? "senator" : "representative"} voted</h2>
          <p className="note" style={{ marginBottom: 16 }}>
            Filled: yea. Ring: nay. Faded: present or not voting. Outlined: independent*.
          </p>
          <div className={`seats${isSenate ? "" : " small"}`}>
            {groups.map((g) => {
              const ms = positions
                .filter((p) => p.caucus_at_vote === g.caucus)
                .sort((a, b) => ORDER[a.position] - ORDER[b.position] || Number(b.party_at_vote !== b.caucus_at_vote) - Number(a.party_at_vote !== a.caucus_at_vote));
              const other = g.present + g.not_voting;
              return (
                <div key={g.caucus} style={{ flex: `${ms.length} 1 0`, ["--c" as string]: groupColor(g.caucus) }}>
                  <div className="gh">
                    <b>{g.caucus === "D" && g.independents ? "Democrats*" : g.caucus === "R" && g.independents ? "Republicans*" : groupName(g.caucus)}</b>
                    <br />
                    <span>
                      {g.yea} yea · {g.nay} nay{other ? ` · ${other} other` : ""}
                    </span>
                  </div>
                  <div className="dots" style={{ ["--s" as string]: `${dotSize}px` }}>
                    {ms.map((m) => (
                      <Link
                        key={m.bioguide_id}
                        className={`dot ${DOT[m.position]}${m.party_at_vote !== m.caucus_at_vote ? " i" : ""}`}
                        href={`/members/${m.bioguide_id}`}
                        title={`${m.first_name} ${m.last_name} (${memberLabel(m.party_at_vote, m.caucus_at_vote, m.state_at_vote)}): ${POSITION_LABEL[m.position]}`}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="two sec">
        <section>
          <h2>Broke with their party ({broke.length})</h2>
          <p className="note">Voted yea or nay against most of their own party.</p>
          {broke.length ? (
            broke.slice(0, BROKE_SHOWN).map((m) => (
              <Link key={m.bioguide_id} className="mrow" href={`/members/${m.bioguide_id}`}>
                <span>
                  <span className="nm">
                    {m.first_name} {m.last_name}
                  </span>{" "}
                  <span className="pp">{memberLabel(m.party_at_vote, m.caucus_at_vote, m.state_at_vote)}</span>
                </span>
                <span className={`pos ${POS_CLASS[m.position]}`}>{POSITION_LABEL[m.position]}</span>
              </Link>
            ))
          ) : (
            <p>Nobody broke ranks on this vote.</p>
          )}
          {broke.length > BROKE_SHOWN ? <p className="note">And {broke.length - BROKE_SHOWN} more; see the full list.</p> : null}
        </section>
        <section>
          <h2>
            All {positions.length} {isSenate ? "senators" : "representatives"}
          </h2>
          <Roster members={roster} />
        </section>
      </div>
    </>
  );
}

/**
 * A Speaker election: members name a candidate instead of voting yea or nay. Shown as each
 * candidate's official total with a party breakdown, and the members who named them. Elections
 * have no party sides, so they're left out of party unity, "broke with their party" and every
 * party statistic.
 */
function ElectionPage({ vote: v, choices, synced }: { vote: VoteRow; choices: CandidateChoice[]; synced: string | null }) {
  const rows = candidateRows(choices, v.official_totals?.candidates);
  const winner = electionWinner(rows);
  const caucuses = sortGroups([...new Set(choices.map((c) => c.caucus_at_vote))].map((caucus) => ({ caucus })));
  const membersFor = (candidate: string) =>
    choices.filter((c) => c.candidate === candidate).sort((a, b) => a.last_name.localeCompare(b.last_name) || a.first_name.localeCompare(b.first_name));
  return (
    <>
      <div className="crumbs">
        <span>{chamberName(v.chamber)} · Roll call {v.roll_number}</span>
        <span>
          {ordinal(v.congress)} Congress, {ordinal(v.session)} session
        </span>
        <span>{longDateTime(v.voted_at)}</span>
      </div>
      <div className="tags">
        <span>Speaker election</span>
      </div>
      <h1 style={{ maxWidth: "30ch" }}>{voteTitle(v)}</h1>
      <p className="lede">
        Members name a candidate instead of voting yea or nay, so this vote isn&apos;t counted in any party statistic.{" "}
        <Link href="/methodology">Definitions</Link>
      </p>
      <div className="result">
        {v.result ? <div className="word">{v.result}</div> : null}
        <div className="big">{winner ? `${winner.candidate} ${winner.total}` : "No winner"}</div>
        <p className="note">
          {winner
            ? "A majority of the votes cast for a person by name."
            : "Nobody had a majority of the votes cast for a person by name on this ballot."}
        </p>
      </div>
      <div className="scroll" style={{ marginTop: 22 }}>
        <table>
          <thead>
            <tr>
              <th className="l">Candidate</th>
              <th>Total</th>
              {caucuses.map((g) => (
                <th key={g.caucus}>{groupName(g.caucus)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.candidate}>
                <td className="l">{r.isAnswer ? <i>{r.candidate}</i> : r.candidate}</td>
                <td>
                  <b>{r.total}</b>
                </td>
                {caucuses.map((g) => (
                  <td key={g.caucus}>{r.groups.find((x) => x.caucus === g.caucus)?.n ?? 0}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {choices.some((c) => c.party_at_vote !== c.caucus_at_vote) ? (
        <p className="note">Independents are counted with the party they caucus with.</p>
      ) : null}
      <p className="note" style={{ marginTop: 14 }}>
        Official record: <a href={v.source_url}>House Clerk roll call</a>
      </p>
      <p style={{ margin: "6px 0 0" }}>
        <Stamp what={`${chamberName(v.chamber)} votes`} at={synced} />
      </p>
      <section className="sec">
        <h2>Who named whom</h2>
        {rows.map((r) => {
          const ms = membersFor(r.candidate);
          return (
            <details key={r.candidate} className="report">
              <summary>
                {r.candidate} ({ms.length}){r.groups.length ? ` · ${breakdownText(r)}` : ""}
              </summary>
              <p>
                {ms.map((m, i) => (
                  <span key={m.bioguide_id}>
                    {i > 0 ? ", " : null}
                    <Link href={`/members/${m.bioguide_id}`}>
                      {m.first_name} {m.last_name}
                    </Link>{" "}
                    <span className="note">{memberLabel(m.party_at_vote, m.caucus_at_vote, m.state_at_vote)}</span>
                  </span>
                ))}
              </p>
            </details>
          );
        })}
      </section>
    </>
  );
}

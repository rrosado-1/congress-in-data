import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Stamp } from "@/components/Stamp";
import { chamberName, shortDate } from "@/lib/format";
import { STATE_NAMES } from "@/lib/states";
import { groupName, POSITION_LABEL } from "@/lib/vote-math";
import { getMember, lastSynced } from "@/lib/votes";

type Params = Promise<{ bioguide: string }>;
const BIOGUIDE = /^[A-Z]\d{6}$/;
const POS_CLASS = { yea: "y", nay: "n", present: "v", not_voting: "v" } as const;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { bioguide } = await params;
  if (!BIOGUIDE.test(bioguide)) return { title: "Member" };
  const data = await getMember(bioguide);
  return { title: data ? data.member.full_name : "Member" };
}

export default async function MemberPage({ params }: { params: Params }) {
  const { bioguide } = await params;
  if (!BIOGUIDE.test(bioguide)) notFound();
  const [data, synced] = await Promise.all([getMember(bioguide), lastSynced()]);
  if (data === undefined) return <p className="note">The database isn&apos;t connected yet.</p>;
  if (data === null) notFound();
  const { member, votes } = data;
  const term = member.terms[0];
  const place = term
    ? `${term.chamber === "senate" ? "Senator" : "Representative"} for ${STATE_NAMES[term.state] ?? term.state}${
        term.chamber === "house" && term.district !== null ? (term.district === 0 ? ", at large" : `, district ${term.district}`) : ""
      }`
    : "";
  const party = term ? (term.party === "Independent" && term.caucus ? `Independent, caucuses with the ${term.caucus}s*` : term.party) : "";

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

      <section className="sec">
        <h2>Recent votes</h2>
        {votes.length === 0 ? (
          <p className="note">No roll call votes on record yet.</p>
        ) : (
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
                      <Link href={`/votes/${mv.vote.id}`}>{mv.vote.title || mv.vote.question || `Roll call ${mv.vote.roll_number}`}</Link>
                      {mv.vote.nomination_ref ? <span className="note"> (nomination)</span> : null}
                    </td>
                    <td data-l={member.last_name}>
                      <span className={`pos ${POS_CLASS[mv.position]}`}>{POSITION_LABEL[mv.position]}</span>
                      {mv.party_at_vote !== mv.caucus_at_vote ? <div className="note">counted with {groupName(mv.caucus_at_vote)}</div> : null}
                    </td>
                    <td data-l="Result" style={{ whiteSpace: "nowrap" }}>
                      {mv.vote.result}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

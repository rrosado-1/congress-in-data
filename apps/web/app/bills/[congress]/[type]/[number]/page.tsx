import type { Metadata } from "next";
import Link from "next/link";
import { notFound, permanentRedirect } from "next/navigation";
import { StageTrack } from "@/components/StageTrack";
import { Stamp } from "@/components/Stamp";
import { RecordIds } from "@/components/RecordIds";
import { TallyBar, TallyKey } from "@/components/TallyBar";
import {
  affiliationLabel,
  affiliationOn,
  BILL_TYPES,
  billPath,
  buildTimeline,
  congressGovBillUrl,
  countText,
  groupCommittees,
  parseBillRoute,
  passageFromActions,
  rollCallName,
  splitCosponsors,
  splitSummary,
  subjectHref,
  summaryBlocks,
  TOPICS_SHOWN,
  type SummaryBlock,
  stageText,
  stageTrack,
  type Cosponsor,
} from "@/lib/bill-view";
import { getBill, type BillSummary, type BillVote } from "@/lib/bills";
import { committeeHref } from "@/lib/committee-view";
import { currentCongress } from "@/lib/congress";
import { billLabel, chamberName, dayDate, mediumDate, ordinal, voteTitle } from "@/lib/format";
import { ResultMark } from "@/components/ResultMark";
import { groupName, passMark, voteOutcome, type PartyTally } from "@/lib/vote-math";
import { lastSynced } from "@/lib/votes";
import { JsonLd } from "@/components/JsonLd";
import { billDescription, breadcrumbLd } from "@/lib/page-meta";
import { pageMetadata, siteUrl } from "@/lib/site";

type Params = Promise<{ congress: string; type: string; number: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const p = await params;
  const route = parseBillRoute(p.congress, p.type, p.number);
  if (!route?.canonical) return { title: "Bill" };
  const label = billLabel(route.id);
  const detail = await getBill(route.id);
  const bill = detail && typeof detail === "object" && detail.state === "ok" ? detail.bill : null;
  const title = bill?.title ?? null;
  return pageMetadata({
    title: title ? `${label}: ${title.length > 90 ? `${title.slice(0, 88).trimEnd()}…` : title}` : label,
    description: bill ? billDescription(bill) : `${label} in the ${ordinal(route.congress)} Congress: its stage, actions, sponsors and roll call votes.`,
    path: `/bills/${route.congress}/${route.type}/${route.number}`,
  });
}

export default async function BillPage({ params }: { params: Params }) {
  const p = await params;
  const route = parseBillRoute(p.congress, p.type, p.number);
  if (!route) notFound();
  if (!route.canonical) permanentRedirect(`/bills/${route.congress}/${route.type}/${route.number}`);
  const [detail, synced] = await Promise.all([getBill(route.id), lastSynced()]);
  if (detail === null) return <p className="note">This information isn&apos;t available right now. Try again in a few minutes.</p>;
  if (detail === "missing") notFound();
  const label = billLabel(route.id);
  const external = congressGovBillUrl(route.congress, route.type, route.number);
  if (detail.state === "not_ready") {
    return (
      <>
        <h1>{label}</h1>
        <p className="lede" role="status">
          Bills are still being added from Congress.gov. Until this one is here, see <a href={external}>{label} on Congress.gov</a>.
        </p>
      </>
    );
  }

  const { bill: b, actions, committees, committeeNames, votes, tallies, talliesAvailable } = detail;
  const type = BILL_TYPES[route.type];
  const sponsor = b.sponsor;
  const sponsorAff = sponsor ? affiliationOn(sponsor, b.introduced_date) : null;
  const timeline = buildTimeline(actions, b.status_seq);
  const setter = timeline.find((e) => e.setsStage);
  const cos = splitCosponsors(detail.cosponsors);
  const groups = groupCommittees(committees, committeeNames);
  const ownVotes = votes.filter((v) => v.linked_bill_id === b.id);
  const related = votes.filter((v) => v.linked_bill_id !== b.id);
  const storedVotes = new Set(votes.map((v) => v.id));
  const title = b.title?.trim() || label;
  const laws = b.laws ?? [];

  return (
    <>
      <JsonLd
        data={breadcrumbLd(siteUrl(), [
          { name: "Home", path: "/" },
          { name: "Bills", path: "/bills" },
          { name: label, path: `/bills/${route.congress}/${route.type}/${route.number}` },
        ])}
      />
      <div className="crumbs">
        <span>
          {type.name.replace(/s$/, "")} · {ordinal(b.congress)} Congress
        </span>
        {b.introduced_date ? <span>Introduced {dayDate(b.introduced_date)}</span> : null}
        {b.origin_chamber ? <span>Started in the {chamberName(b.origin_chamber)}</span> : null}
      </div>
      <div className="tags">
        {b.policy_area ? (
          <Link href={`/bills?${new URLSearchParams({ policy: b.policy_area }).toString()}`} style={{ textDecoration: "none" }}>
            <span>{b.policy_area}</span>
          </Link>
        ) : null}
      </div>
      <h1 className={title.length > 90 ? "long" : undefined}>
        {label}
        {b.title ? `: ${b.title}` : null}
      </h1>
      <p className="lede">
        Sponsor:{" "}
        {sponsor ? (
          <>
            {sponsor.is_stub ? (
              <>
                {sponsor.first_name} {sponsor.last_name}
              </>
            ) : (
              <Link href={`/members/${sponsor.bioguide_id}`}>
                {sponsor.first_name} {sponsor.last_name}
              </Link>
            )}{" "}
            ({affiliationLabel(sponsorAff)})
          </>
        ) : (
          "none on record"
        )}
        {" · "}
        <a href={external}>See it on Congress.gov</a>
      </p>
      {sponsor?.is_stub ? (
        <p className="note">The sponsor isn&apos;t in the member records yet; their party shows once congress-legislators lists them.</p>
      ) : null}

      <section className="sec" aria-labelledby="status">
        <div className="result">
          <h2 id="status" className="word" style={{ font: "inherit", fontWeight: 700, fontSize: 18, margin: 0 }}>
            {stageText(b.status_stage, b.status_detail)}
            {b.status_date ? <span className="note" style={{ fontWeight: 400 }}> · {dayDate(b.status_date)}</span> : null}
          </h2>
          <StageTrack steps={stageTrack(route.type, b.status_stage, b.title, b.status_detail, passageFromActions(actions, b.status_seq, ownVotes))} />
          {laws.length ? (
            <div className="laws" aria-label="Laws">
              {laws.map((l) => (
                <span key={l}>{l}</span>
              ))}
            </div>
          ) : null}
          <p className="note" style={{ marginTop: 12 }}>
            {setter ? (
              <>
                Set by the action of {dayDate(setter.date)}: <a href={`#a${setter.seqs[0]}`}>{setter.text.replace(/\.$/, "")}</a>.{" "}
              </>
            ) : null}
            {b.status_stage ? null : "The stage is worked out from the bill's actions once they're in. "}
            <Link href="/methodology#stages">How stages are worked out</Link>
          </p>
        </div>
      </section>

      <SummarySection summary={detail.summary} />
      {detail.subjects ? <TopicsSection subjects={detail.subjects} congress={b.congress} /> : null}

      {ownVotes.length || related.length ? (
        <section className="sec" aria-labelledby="rollcalls">
          <h2 id="rollcalls">Roll calls</h2>
          {talliesAvailable ? <TallyKey /> : null}
          {ownVotes.length ? (
            <VoteTable votes={ownVotes} tallies={tallies} />
          ) : (
            <p className="note">No roll call is linked to this bill itself.</p>
          )}
          {related.length ? (
            <>
              <h3 style={{ marginTop: 22 }}>Related votes</h3>
              <p className="note">
                Roll calls this bill&apos;s actions cite that the roll call record files under another measure, such as the rule that brought it to the floor.
              </p>
              <VoteTable votes={related} tallies={tallies} showBill />
            </>
          ) : null}
          {!talliesAvailable ? <p className="note">Party breakdowns aren&apos;t available yet.</p> : null}
        </section>
      ) : null}

      <section className="sec" aria-labelledby="timeline">
        <h2 id="timeline">Actions</h2>
        {timeline.length === 0 ? (
          <p className="note">No actions have been added for this bill yet.</p>
        ) : (
          <>
            <p className="note">
              Oldest first. A step recorded by more than one office is shown once.
              {detail.actionsCapped ? ` Only the first ${actions.length.toLocaleString("en-US")} actions are shown.` : null}
            </p>
            <ol className="tl">
              {timeline.map((e) => (
                <li key={e.seqs[0]} id={`a${e.seqs[0]}`} className={e.setsStage ? "set" : undefined}>
                  <div className="tld">
                    <time dateTime={e.date}>{dayDate(e.date)}</time>
                    {e.chamber ? <span>{chamberName(e.chamber)}</span> : null}
                    {e.setsStage ? <span className="setby">Stage: {stageText(b.status_stage, b.status_detail)}</span> : null}
                  </div>
                  <div className="txt">{e.text}</div>
                  {e.voteIds.length ? (
                    <div className="note">
                      {e.voteIds.map((v, i) => (
                        <span key={v}>
                          {i > 0 ? ", " : null}
                          {storedVotes.has(v) ? <Link href={`/votes/${v}`}>{rollCallName(v)}</Link> : rollCallName(v)}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </li>
              ))}
            </ol>
          </>
        )}
      </section>

      <div className="two sec">
        <section aria-labelledby="cosponsors">
          <h2 id="cosponsors">Cosponsors ({cos.current.length})</h2>
          {cos.current.length ? (
            <>
              <p className="note">{countText(cos.groups)}. Party as of the day each signed on.</p>
              <ul className="clist">
                {cos.current.map((c) => (
                  <CosponsorItem key={c.bioguide_id} c={c} />
                ))}
              </ul>
            </>
          ) : (b.cosponsor_count ?? 0) > 0 ? (
            <p className="note">Congress.gov lists {b.cosponsor_count}; the list hasn&apos;t been added here yet.</p>
          ) : (
            <p className="note">None.</p>
          )}
          {cos.withdrawn.length ? (
            <>
              <h3 style={{ marginTop: 22 }}>Withdrawn ({cos.withdrawn.length})</h3>
              <ul className="clist">
                {cos.withdrawn.map((c) => (
                  <CosponsorItem key={c.bioguide_id} c={c} />
                ))}
              </ul>
            </>
          ) : null}
        </section>
        <section aria-labelledby="committees">
          <h2 id="committees">Committees</h2>
          {groups.length === 0 ? (
            <p className="note">No committee activity recorded.</p>
          ) : (
            <ul className="clist">
              {groups.map((g) => (
                <li key={g.code} style={g.parent && groups.some((x) => x.code === g.parent) ? { paddingLeft: 18 } : undefined}>
                  {g.name ? (
                    <Link href={committeeHref(g.code, { congress: b.congress }, currentCongress())}>
                      <b>{g.name}</b>
                    </Link>
                  ) : (
                    <b>
                      {g.parent ? "Subcommittee" : "Committee"} {g.code.toUpperCase()}
                    </b>
                  )}
                  <div className="note">{g.activities.map((a) => `${activityWord(a.activity)} ${dayDate(a.date)}`).join(" · ")}</div>
                </li>
              ))}
            </ul>
          )}
          {groups.some((g) => !g.name) ? (
            <p className="note">Some committees aren&apos;t on record yet; the actions above name each committee in full.</p>
          ) : null}
          <RecordIds items={groups.filter((g) => g.name).map((g) => ({ label: g.name!, value: g.code.toUpperCase() }))} />
        </section>
      </div>

      <p className="note sec">
        Latest action{b.latest_action_date ? ` (${dayDate(b.latest_action_date)})` : ""}: {b.latest_action_text ?? "none recorded"}
      </p>
      <p style={{ margin: "6px 0 0" }}>
        <Stamp what="Bills" at={synced} />
      </p>
    </>
  );
}

function SummarySection({ summary }: { summary: BillSummary | null }) {
  const blocks = summaryBlocks(summary?.text);
  const { first, rest } = splitSummary(blocks);
  return (
    <section className="sec" aria-labelledby="summary">
      <h2 id="summary">Summary</h2>
      {summary && blocks.length ? (
        <>
          <p className="note">
            Written by the Congressional Research Service for the version {summary.action_desc ? <>&ldquo;{summary.action_desc}&rdquo; </> : null}
            of {dayDate(summary.action_date)}, from Congress.gov.
          </p>
          <div className="crs">
            <SummaryBlocks blocks={first} />
            {rest.length ? (
              <details className="more">
                <summary>
                  <span className="o">Read the whole summary</span>
                  <span className="c">Show less</span>
                </summary>
                <SummaryBlocks blocks={rest} />
              </details>
            ) : null}
          </div>
        </>
      ) : (
        <p className="note">
          No summary yet. The Congressional Research Service writes one for most bills, often weeks after a bill is introduced or changed.
        </p>
      )}
    </section>
  );
}

function SummaryBlocks({ blocks }: { blocks: SummaryBlock[] }) {
  return (
    <>
      {blocks.map((block, i) =>
        block.kind === "heading" ? (
          <p key={i} className="crsh">
            {block.text}
          </p>
        ) : block.kind === "list" ? (
          block.ordered ? (
            <ol key={i}>
              {block.items.map((item, j) => (
                <li key={j}>{item}</li>
              ))}
            </ol>
          ) : (
            <ul key={i}>
              {block.items.map((item, j) => (
                <li key={j}>{item}</li>
              ))}
            </ul>
          )
        ) : (
          <p key={i}>{block.text}</p>
        ),
      )}
    </>
  );
}

function TopicsSection({ subjects, congress }: { subjects: string[]; congress: number }) {
  const latest = currentCongress();
  const chip = (s: string) => (
    <Link key={s} href={subjectHref(s, congress, latest)}>
      <span>{s}</span>
    </Link>
  );
  return (
    <section className="sec" aria-labelledby="topics">
      <h2 id="topics">Topics</h2>
      {subjects.length ? (
        <>
          <p className="note">
            Subject terms the Congressional Research Service assigned. Each opens the bills that share it.{" "}
            <Link href={congress === latest ? "/bills/topics" : `/bills/topics?congress=${congress}`}>All topics</Link>
          </p>
          <div className="tags topics">{subjects.slice(0, TOPICS_SHOWN).map(chip)}</div>
          {subjects.length > TOPICS_SHOWN ? (
            <details className="more">
              <summary>
                <span className="o">
                  Show {subjects.length - TOPICS_SHOWN} more {subjects.length - TOPICS_SHOWN === 1 ? "topic" : "topics"}
                </span>
                <span className="c">Show fewer</span>
              </summary>
              <div className="tags topics">{subjects.slice(TOPICS_SHOWN).map(chip)}</div>
            </details>
          ) : null}
        </>
      ) : (
        <p className="note">The Congressional Research Service hasn&apos;t assigned topics to this bill yet.</p>
      )}
    </section>
  );
}

function CosponsorItem({ c }: { c: Cosponsor }) {
  const linked = c.member && !c.member.is_stub;
  return (
    <li>
      {linked ? <Link href={`/members/${c.bioguide_id}`}>{c.name}</Link> : c.name} <span className="pp">{affiliationLabel(c.affiliation)}</span>
      <div className="note">
        {c.withdrawn_date
          ? `Withdrew ${dayDate(c.withdrawn_date)}${c.sponsorship_date ? ` (signed on ${dayDate(c.sponsorship_date)})` : ""}`
          : c.is_original
            ? "Original cosponsor"
            : c.sponsorship_date
              ? `Signed on ${dayDate(c.sponsorship_date)}`
              : null}
      </div>
    </li>
  );
}

function VoteTable({ votes, tallies, showBill = false }: { votes: BillVote[]; tallies: Map<string, PartyTally[]>; showBill?: boolean }) {
  // The asterisk marks independents counted with the Democrats; shown only when a vote here has any.
  const star = votes.some((v) => (tallies.get(v.id) ?? []).some((t) => t.caucus === "D" && t.independents > 0)) ? "*" : "";
  return (
    <>
      <div className="scroll">
        <table className="stack">
          <thead>
            <tr>
              <th>Date</th>
              <th className="l">Vote</th>
              <th>Result</th>
              <th>Dem.{star}</th>
              <th>Rep.</th>
            </tr>
          </thead>
          <tbody>
            {votes.map((v) => {
              const groups = tallies.get(v.id) ?? [];
              const g = (c: string) => groups.find((x) => x.caucus === c);
              const others = groups.filter((x) => x.caucus !== "D" && x.caucus !== "R");
              const yn = (c: string) => {
                const t = g(c);
                return t ? `${t.yea}–${t.nay}` : "";
              };
              const totals = v.official_totals;
              const other = showBill && v.linked_bill_id ? billPath(v.linked_bill_id) : null;
              return (
                <tr key={v.id}>
                  <td data-l="Date" style={{ whiteSpace: "nowrap" }}>
                    <span>
                      {mediumDate(v.voted_at)}
                      <br />
                      <span className="note">
                        {chamberName(v.chamber)} {v.roll_number}
                      </span>
                    </span>
                  </td>
                  <td data-l="" className="l">
                    <Link href={`/votes/${v.id}`}>{v.question ?? voteTitle(v)}</Link>
                    {showBill && v.linked_bill_id ? (
                      <div className="note">
                        On {other ? <Link href={other}>{billLabel(v.linked_bill_id)}</Link> : billLabel(v.linked_bill_id)}
                      </div>
                    ) : null}
                    {others.length > 0 ? <div className="note">{others.map((o) => `${groupName(o.caucus)} ${o.yea}–${o.nay}`).join(" · ")}</div> : null}
                    {groups.length > 0 ? <TallyBar groups={groups} mark={passMark(v.majority_required, v.chamber, groups, v)} /> : null}
                  </td>
                  <td data-l="Result" style={{ whiteSpace: "nowrap" }}>
                    <span>
                      <ResultMark outcome={voteOutcome(v.result)} />
                      {`${v.result ?? ""} ${totals ? `${totals.yea}–${totals.nay}` : ""}`}
                    </span>
                  </td>
                  <td data-l={`Dem.${star} yea–nay`} style={{ whiteSpace: "nowrap" }}>
                    {yn("D")}
                  </td>
                  <td data-l="Rep. yea–nay" style={{ whiteSpace: "nowrap" }}>
                    {yn("R")}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {star ? <p className="note">* Including independents who caucus with the Democrats.</p> : null}
    </>
  );
}

/** "Referred Mar 24, 2025" rather than Congress.gov's "Referred to Mar 24, 2025": the committee is named above. */
function activityWord(activity: string): string {
  return activity.replace(/\s+(to|from|by)$/i, "");
}

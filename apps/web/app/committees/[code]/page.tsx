import type { Metadata } from "next";
import Link from "next/link";
import { RecordIds } from "@/components/RecordIds";
import { notFound, permanentRedirect } from "next/navigation";
import { BillItem } from "@/components/BillItem";
import { LeaderLine, MemberName } from "@/components/CommitteeBits";
import { PartySplit } from "@/components/PartySplit";
import { Stamp } from "@/components/Stamp";
import { billPath, countText } from "@/lib/bill-view";
import {
  ACTIVITY_FILTERS,
  ACTIVITY_PHRASES,
  activityLabel,
  billFunnel,
  CHAMBER_HEADINGS,
  COMMITTEE_BILL_PAGE_SIZE,
  committeeHref,
  committeeLeaders,
  committeePageState,
  committeesHref,
  congressGovCommitteeUrl,
  isFullCommittee,
  parseCommitteeCode,
  partySplit,
  percentText,
  rostersByCode,
  rosterSides,
  sumCounts,
  TITLE_LABELS,
  type ActivityFilter,
  type BillCounts,
  type CommitteePageState,
  type RosterMember,
} from "@/lib/committee-view";
import { getCommittee, getCommitteeBills, type CommitteeDetail } from "@/lib/committees";
import { congressChoices, currentCongress, pickCongress } from "@/lib/congress";
import { billLoad } from "@/lib/feed";
import { billLabel, dayDate, ordinal } from "@/lib/format";
import { JsonLd } from "@/components/JsonLd";
import { breadcrumbLd, committeeDescription, type CommitteeFacts } from "@/lib/page-meta";
import { pageMetadata, siteUrl } from "@/lib/site";

type Params = Promise<{ code: string }>;
type Search = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ params, searchParams }: { params: Params; searchParams: Search }): Promise<Metadata> {
  const parsed = parseCommitteeCode((await params).code);
  if (!parsed?.canonical) return { title: "Committee" };
  const detail = await getCommittee(parsed.code, pickCongress((await searchParams).congress));
  if (!detail || typeof detail !== "object" || detail.state !== "ok") return { title: "Committee" };
  const query = await searchParams;
  const facts = committeeFacts(parsed.code, detail, pickCongress(query.congress));
  return pageMetadata({
    title: detail.here?.name ?? detail.record?.name ?? "Committee",
    description: facts ? committeeDescription(facts) : `${detail.record?.name ?? `Committee ${parsed.code.toUpperCase()}`}: its members and the bills referred to it.`,
    path: `/committees/${parsed.code}`,
    query,
  });
}

/** What the description says: the name, chamber, kind and Congress, its leaders and running members. */
function committeeFacts(code: string, d: CommitteeDetail, congress: number): CommitteeFacts | null {
  const name = d.here?.name ?? d.record?.name;
  const chamber = d.here?.chamber ?? d.record?.chamber;
  if (!name || !chamber) return null;
  const roster = rostersByCode(d.stints, d.members, d.snapshots.latest, d.snapshots.first).get(code) ?? [];
  const leaders = committeeLeaders(roster);
  const leader = (l: (typeof leaders)["chair"]) => (l ? { label: l.label, name: l.member.name } : null);
  return {
    name,
    chamber,
    subcommittee: !(isFullCommittee(code) && !d.parent),
    congress,
    chair: d.here ? leader(leaders.chair) : null,
    ranking: d.here ? leader(leaders.ranking) : null,
    members: d.here ? roster.filter((m) => m.running).length : 0,
    referred: d.here && d.counts ? (d.counts.get(code)?.referred ?? 0) : null,
  };
}

export default async function CommitteePage({ params, searchParams }: { params: Params; searchParams: Search }) {
  const raw = (await params).code;
  const parsed = parseCommitteeCode(raw);
  if (!parsed) notFound();
  const query = await searchParams;
  const now = new Date();
  const latest = currentCongress(now);
  const choices = congressChoices(now);
  const s = committeePageState(query, pickCongress(query.congress, now));
  const { code } = parsed;
  if (!parsed.canonical) permanentRedirect(committeeHref(code, s, latest));

  const [detail, load] = await Promise.all([getCommittee(code, s.congress), billLoad(s.congress)]);
  if (detail === null) return <p className="note">The database isn&apos;t connected yet.</p>;
  if (detail === "missing") notFound();
  if (detail.state === "not_ready") {
    return (
      <>
        <div className="crumbs">
          <Link href="/committees">Committees</Link>
        </div>
        <h1>Committee {code.toUpperCase()}</h1>
        <p className="lede" role="status">
          Committees appear after the next nightly sync. Meanwhile each bill&apos;s page lists the committees it was referred to.
        </p>
      </>
    );
  }
  return <Committee code={code} d={detail} s={s} latest={latest} choices={choices} load={load} />;
}

async function Committee({
  code,
  d,
  s,
  latest,
  choices,
  load,
}: {
  code: string;
  d: CommitteeDetail;
  s: CommitteePageState;
  latest: number;
  choices: number[];
  load: Awaited<ReturnType<typeof billLoad>>;
}) {
  const name = d.here?.name ?? d.record?.name ?? `Committee ${code.toUpperCase()}`;
  const chamber = d.here?.chamber ?? d.record?.chamber ?? null;
  const type = d.here?.type ?? d.record?.type ?? null;
  const full = isFullCommittee(code) && !d.parent;
  const joint = chamber === "joint";
  const href = (change: Partial<CommitteePageState>) => committeeHref(code, s, latest, change);
  const heldIn = new Set(d.congresses.map((c) => c.congress));
  const congressChips = choices.filter((c) => heldIn.has(c) || c === s.congress);

  const head = (
    <>
      <JsonLd
        data={breadcrumbLd(siteUrl(), [
          { name: "Home", path: "/" },
          { name: "Committees", path: "/committees" },
          ...(d.parent ? [{ name: d.parent.name, path: `/committees/${d.parent.code}` }] : []),
          { name, path: `/committees/${code}` },
        ])}
      />
      <div className="crumbs">
        <Link href={committeesHref(s.congress, latest)}>Committees</Link>
        {d.parent ? <Link href={committeeHref(d.parent.code, { congress: s.congress }, latest)}>{d.parent.name}</Link> : null}
      </div>
      <Stamp what="Committee rosters" at={d.snapshots.latestAt} />
      <h1>{name}</h1>
      <p className="lede">
        {[
          chamber ? (chamber === "joint" ? "Joint committee of the House and Senate" : `${CHAMBER_HEADINGS[chamber]} ${full ? "committee" : "subcommittee"}`) : null,
          type && !["Standing", "Subcommittee", "Joint"].includes(type) ? type : null,
          `${ordinal(s.congress)} Congress`,
        ]
          .filter(Boolean)
          .join(" · ")}
        {d.parent ? (
          <>
            . Part of the <Link href={committeeHref(d.parent.code, { congress: s.congress }, latest)}>{d.parent.name}</Link>
          </>
        ) : null}
        .
      </p>
      <p className="note">
        {d.record?.url ? (
          <>
            <a href={d.record.url}>Committee website</a> ·{" "}
          </>
        ) : null}
        {chamber ? <a href={congressGovCommitteeUrl(chamber, code, d.parent?.name ?? name)}>On Congress.gov</a> : null}
      </p>
      {congressChips.length > 1 ? (
        <div className="chips" role="group" aria-label="Congress" style={{ marginTop: 18 }}>
          {congressChips.map((c) => (
            <Link
              key={c}
              className="chip"
              href={committeeHref(code, { congress: c }, latest)}
              data-on={c === s.congress || undefined}
              aria-current={c === s.congress ? "true" : undefined}
            >
              {ordinal(c)} Congress
            </Link>
          ))}
        </div>
      ) : null}
    </>
  );

  if (!d.here) {
    const others = d.congresses.filter((c) => choices.includes(c.congress));
    return (
      <>
        {head}
        <p className="note" role="status" style={{ marginTop: 18 }}>
          This committee isn&apos;t listed in the {ordinal(s.congress)} Congress
          {others.length > 0 ? (
            <>
              . See it in the{" "}
              {others.map((c, i) => (
                <span key={c.congress}>
                  {i > 0 ? ", " : ""}
                  <Link href={committeeHref(code, { congress: c.congress }, latest)}>{ordinal(c.congress)} Congress</Link>
                </span>
              ))}
            </>
          ) : null}
          .
        </p>
      </>
    );
  }

  const bills = await getCommitteeBills(code, s.congress, s.activity, s.page, COMMITTEE_BILL_PAGE_SIZE);
  const rosters = rostersByCode(d.stints, d.members, d.snapshots.latest, d.snapshots.first);
  const roster = rosters.get(code) ?? [];
  const sides = rosterSides(roster);
  const split = partySplit(roster);
  const leaders = committeeLeaders(roster);
  const independents = roster.some((m) => m.running && m.affiliation && m.affiliation.party !== m.affiliation.caucus);
  const own = d.counts?.get(code) ?? null;
  const subCounts = d.counts ? d.subcommittees.map((x) => d.counts!.get(x.code)).filter((c): c is BillCounts => !!c) : [];
  const subSum = subCounts.length > 0 ? sumCounts(subCounts) : null;

  return (
    <>
      {head}
      {d.record?.jurisdiction ? (
        <details style={{ marginTop: 14, maxWidth: "68ch" }}>
          <summary style={{ cursor: "pointer", fontWeight: 500 }}>Jurisdiction</summary>
          <p className="note" style={{ whiteSpace: "pre-line" }}>
            {d.record.jurisdiction}
          </p>
          <p className="note">
            From the <a href="https://github.com/unitedstates/congress-legislators">congress-legislators</a> project&apos;s committee list.
          </p>
        </details>
      ) : null}

      <section className="sec" aria-labelledby="h-members">
        <div className="sechead">
          <h2 id="h-members">Members</h2>
          {d.snapshots.latest ? <span className="note">As of {dayDate(d.snapshots.latest)}</span> : null}
        </div>
        {!d.snapshots.latest ? (
          <p className="note" role="status">
            Rosters for the {ordinal(s.congress)} Congress aren&apos;t published yet; members appear here once they are.
            {s.congress > Math.min(...choices) ? (
              <>
                {" "}
                <Link href={committeeHref(code, { congress: s.congress - 1 }, latest)}>See the {ordinal(s.congress - 1)} Congress</Link>.
              </>
            ) : null}
          </p>
        ) : roster.length === 0 ? (
          <p className="note" role="status">
            The roster source publishes no members for this committee.
          </p>
        ) : (
          <>
            <p>
              <LeaderLine leaders={leaders} />
            </p>
            <PartySplit groups={split} />
            <div className="two" style={{ marginTop: 18 }}>
              <SideList title="Majority" members={sides.majority} joint={joint} />
              <SideList title="Minority" members={sides.minority} joint={joint} />
            </div>
            {sides.noSide.length > 0 ? <SideList title="No side listed" members={sides.noSide} joint={joint} /> : null}
            {sides.former.length > 0 ? (
              <div style={{ marginTop: 22 }}>
                <h3>Seen earlier this Congress</h3>
                <ul className="clist">
                  {sides.former.map((m) => (
                    <li key={`${m.bioguideId}-${m.firstSeen}`}>
                      <MemberName m={m} chamber={joint} />
                      <div className="note">
                        {m.side ? `${m.side === "majority" ? "Majority" : "Minority"} side` : "No side listed"}
                        {m.title ? `, ${TITLE_LABELS[m.title]}` : ""} ·{" "}
                        {m.firstSeen === m.lastSeen ? `seen on ${dayDate(m.firstSeen)}` : `seen from ${dayDate(m.firstSeen)} until ${dayDate(m.lastSeen)}`}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="note" style={{ marginTop: 14 }}>
              {independents ? <p className="note">* An independent counted with the party they caucus with (I*).</p> : null}
              <p className="note">
                Sides are the roster&apos;s majority and minority; the party split counts current members by the party they caucus with, leaving out
                ex officio members. {d.snapshots.first ? <>Assignments recorded from {dayDate(d.snapshots.first)}; dates are when the site saw a change. </> : null}
                <Link href="/methodology#committee-sides">More</Link>
              </p>
            </div>
          </>
        )}
      </section>

      {d.subcommittees.length > 0 ? (
        <section className="sec" aria-labelledby="h-subs">
          <h2 id="h-subs">Subcommittees</h2>
          <ul className="clist">
            {d.subcommittees.map((x) => {
              const r = rosters.get(x.code) ?? [];
              const n = r.filter((m) => m.running).length;
              const c = d.counts?.get(x.code);
              return (
                <li key={x.code}>
                  <Link href={committeeHref(x.code, { congress: s.congress }, latest)}>{x.name}</Link>
                  {n > 0 ? (
                    <div className="note">
                      <LeaderLine leaders={committeeLeaders(r)} />
                    </div>
                  ) : null}
                  <div className="note">
                    {[
                      d.snapshots.latest ? (n > 0 ? `${n} ${n === 1 ? "member" : "members"} · ${countText(partySplit(r))}` : "No roster published") : null,
                      c && c.bills > 0 ? `${c.bills.toLocaleString("en-US")} ${c.bills === 1 ? "bill" : "bills"} with activity` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section className="sec" aria-labelledby="h-bills">
        <h2 id="h-bills">Bills</h2>
        {load && load.unfinished ? (
          <p className="note">The bill load isn&apos;t finished yet, so these counts may be incomplete.</p>
        ) : null}
        {!d.counts ? (
          <p className="note">Bill counts appear once the site&apos;s database update is applied.</p>
        ) : !own || own.bills === 0 ? (
          <p className="note">
            No {ordinal(s.congress)} Congress bill lists activity by this committee itself{subSum ? "; see its subcommittees" : ""}.
          </p>
        ) : (
          <>
            <div className="figs">
              <div>
                <b>{own.referred.toLocaleString("en-US")}</b>
                <span>referred</span>
              </div>
              <div>
                <b>{own.hearings.toLocaleString("en-US")}</b>
                <span>with hearings</span>
              </div>
              <div>
                <b>{own.markup.toLocaleString("en-US")}</b>
                <span>marked up</span>
              </div>
              <div>
                <b>{own.reported.toLocaleString("en-US")}</b>
                <span>reported</span>
              </div>
              <div>
                <b>{own.discharged.toLocaleString("en-US")}</b>
                <span>discharged</span>
              </div>
              {own.other_activity > 0 ? (
                <div>
                  <b>{own.other_activity.toLocaleString("en-US")}</b>
                  <span>other activity</span>
                </div>
              ) : null}
            </div>
            {own.referred > 0 ? <FunnelSection own={own} unstaged={d.unstaged ? (d.unstaged.get(code) ?? 0) : null} /> : null}
          </>
        )}
        {subSum && (subSum.referred || subSum.hearings || subSum.markup || subSum.reported || subSum.discharged) ? (
          <p className="note" style={{ marginTop: 12 }}>
            Plus, in its subcommittees: {subLine(subSum)}. A bill can be counted in more than one subcommittee.
          </p>
        ) : null}
        {d.counts ? (
          <p className="note">
            Counts are of distinct bills, each counted once per kind of activity.{" "}
            <Link href="/methodology#committee-counts">What each count means</Link>
          </p>
        ) : null}

        {own && own.bills > 0 ? <BillList code={code} s={s} href={href} bills={bills} /> : null}
      </section>
    </>
  );
}

function FunnelSection({ own, unstaged }: { own: BillCounts; unstaged: number | null }) {
  const bills = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "bill" : "bills"}`;
  if (unstaged === null) {
    return <p className="note" style={{ marginTop: 22 }}>How far the referred bills got appears once the site&apos;s database update is applied.</p>;
  }
  const f = billFunnel(own, unstaged);
  const why = (
    <>
      Bills loaded before stages were worked out get theirs after the bill load. <Link href="/methodology#committee-counts">More</Link>
    </>
  );
  if (f.known === 0) {
    return (
      <>
        <h3 style={{ marginTop: 22 }}>How far the referred bills got</h3>
        <p className="note" role="status">
          Not known yet:{" "}
          {own.referred === 1 ? "the bill referred here has no stage on record yet." : `none of the ${bills(own.referred)} referred here has a stage on record yet.`}{" "}
          {why}
        </p>
      </>
    );
  }
  return (
    <>
      <h3 style={{ marginTop: 22 }}>How far the referred bills got</h3>
      {f.unknown > 0 ? (
        <p className="note" role="status">
          {bills(f.unknown)} of the {own.referred.toLocaleString("en-US")} referred {f.unknown === 1 ? "has" : "have"} no stage on record yet, so{" "}
          {f.unknown === 1 ? "it's" : "they're"} left out and the shares below are of the other {f.known.toLocaleString("en-US")}. These figures will
          change as stages are filled in. {why}
        </p>
      ) : null}
      <dl className="kv" style={{ maxWidth: 420 }}>
        {f.steps.map((step) => (
          <div key={step.label} style={{ display: "contents" }}>
            <dt>{step.label}</dt>
            <dd>
              {step.n.toLocaleString("en-US")} <span className="note">({percentText(step.share)})</span>
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function subLine(c: ReturnType<typeof sumCounts>): string {
  const parts: [number, string][] = [
    [c.referred, "referred"],
    [c.hearings, "with hearings"],
    [c.markup, "marked up"],
    [c.reported, "reported"],
    [c.discharged, "discharged"],
  ];
  return parts
    .filter(([n]) => n > 0)
    .map(([n, w]) => `${n.toLocaleString("en-US")} ${w}`)
    .join(", ");
}

function SideList({ title, members, joint }: { title: string; members: RosterMember[]; joint: boolean }) {
  const split = partySplit(members);
  return (
    <div>
      <h3>
        {title}
        {split.length > 0 ? <span className="note" style={{ fontWeight: 400 }}> · {countText(split)}</span> : null}
      </h3>
      {members.length === 0 ? (
        <p className="note">None listed.</p>
      ) : (
        <ul className="clist">
          {members.map((m) => (
            <li key={`${m.bioguideId}-${m.firstSeen}`}>
              <MemberName m={m} chamber={joint} />
              {m.title ? <b> · {TITLE_LABELS[m.title]}</b> : null}
              {m.since ? <span className="note"> · seen from {dayDate(m.since)}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function BillList({
  code,
  s,
  href,
  bills,
}: {
  code: string;
  s: CommitteePageState;
  href: (change: Partial<CommitteePageState>) => string;
  bills: Awaited<ReturnType<typeof getCommitteeBills>>;
}) {
  return (
    <div id="bills" style={{ marginTop: 22 }}>
      <div className="chips" role="group" aria-label="Activity">
        {(Object.keys(ACTIVITY_FILTERS) as ActivityFilter[]).map((k) => (
          <Link
            key={k}
            className="chip"
            href={`${href({ activity: k })}#bills`}
            data-on={k === s.activity || undefined}
            aria-current={k === s.activity ? "true" : undefined}
          >
            {ACTIVITY_FILTERS[k]}
          </Link>
        ))}
      </div>
      {!bills ? null : bills.state === "not_ready" ? (
        <p className="note" role="status">
          The bill list appears once the site&apos;s database update is applied.
        </p>
      ) : bills.bills.length === 0 && s.page > 1 && bills.total > 0 ? (
        <p className="note" role="status">
          No more results. <Link href={href({ page: 1 })}>Back to the first page</Link>
        </p>
      ) : bills.bills.length === 0 ? (
        <p className="note" role="status">
          No bills with this kind of activity. <Link href={href({ activity: "all" })}>Show all activity</Link>
        </p>
      ) : (
        <>
          <p className="note" role="status" style={{ marginBottom: 10 }}>
            {bills.total.toLocaleString("en-US")} {bills.total === 1 ? "bill" : "bills"}
            {s.activity === "all" ? "" : ` ${ACTIVITY_PHRASES[s.activity]}`}, newest committee activity first.
            {bills.capped ? " Only part of the list could be read." : ""}
          </p>
          <ul className="bills">
            {bills.bills.map((b) => {
              const activity = (
                <p className="note">
                  {b.activities.map((a, i) => (
                    <span key={`${a.activity}-${a.date}`}>
                      {i > 0 ? " · " : ""}
                      {activityLabel(a.activity)} {dayDate(a.date)}
                    </span>
                  ))}
                </p>
              );
              if (b.bill) {
                return (
                  <BillItem key={b.billId} b={b.bill}>
                    {activity}
                  </BillItem>
                );
              }
              const path = billPath(b.billId);
              return (
                <li key={b.billId} className="billrow">
                  <div className="bhead">
                    {path ? (
                      <Link className="bno" href={path}>
                        {billLabel(b.billId)}
                      </Link>
                    ) : (
                      <b>{billLabel(b.billId)}</b>
                    )}
                    <span className="note">Not loaded yet</span>
                  </div>
                  {activity}
                </li>
              );
            })}
          </ul>
          <nav className="pager" aria-label="Pages">
            {s.page > 1 ? <Link href={`${href({ page: s.page - 1 })}#bills`}>Previous</Link> : <span />}
            <span className="note">
              {((s.page - 1) * COMMITTEE_BILL_PAGE_SIZE + 1).toLocaleString("en-US")}–
              {((s.page - 1) * COMMITTEE_BILL_PAGE_SIZE + bills.bills.length).toLocaleString("en-US")} of {bills.total.toLocaleString("en-US")}
            </span>
            {s.page * COMMITTEE_BILL_PAGE_SIZE < bills.total ? <Link href={`${href({ page: s.page + 1 })}#bills`}>Next</Link> : <span />}
          </nav>
        </>
      )}
      <p className="note" style={{ marginTop: 10 }}>
        Lists activity recorded under this committee itself, not under any subcommittee of it.
      </p>
      <RecordIds items={[{ label: "Committee code", value: code.toUpperCase() }]} />
    </div>
  );
}

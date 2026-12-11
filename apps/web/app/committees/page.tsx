import type { Metadata } from "next";
import Link from "next/link";
import { JumpLinks } from "@/components/JumpLinks";
import { LeaderLine } from "@/components/CommitteeBits";
import { PartySplit } from "@/components/PartySplit";
import { Stamp } from "@/components/Stamp";
import {
  CHAMBER_HEADINGS,
  COMMITTEE_CHAMBERS,
  committeeHref,
  committeeLeaders,
  committeesHref,
  committeeTree,
  partySplit,
  rostersByCode,
  runningRosters,
  type BillCounts,
  type CommitteeCongressRow,
  type RosterMember,
} from "@/lib/committee-view";
import { listCommittees } from "@/lib/committees";
import { congressChoices, currentCongress, pickCongress } from "@/lib/congress";
import { listDescription } from "@/lib/page-meta";
import { pageMetadata } from "@/lib/site";
import { billLoad } from "@/lib/feed";
import { dayDate, ordinal } from "@/lib/format";

type Search = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  // The bare list is canonical; a filtered, sorted, searched or later page is noindex, follow.
  return pageMetadata({ title: "Committees", description: listDescription("committees", currentCongress(new Date())), path: "/committees", query: await searchParams });
}

export default async function CommitteesPage({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const now = new Date();
  const latest = currentCongress(now);
  const choices = congressChoices(now);
  const congress = pickCongress(params.congress, now);
  const [list, load] = await Promise.all([listCommittees(congress), billLoad(congress)]);

  const header = (
    <>
      <Stamp what="Committee rosters" at={list?.state === "ok" ? list.snapshots.latestAt : null} />
      <h1>Committees</h1>
      <p className="lede">
        The House, Senate and joint committees of the {ordinal(congress)} Congress and their subcommittees: who leads each, how its seats split by
        party, and how many bills were referred to it.
      </p>
      {choices.length > 1 ? (
        <div className="chips" role="group" aria-label="Congress" style={{ marginTop: 18 }}>
          {choices.map((c) => (
            <Link
              key={c}
              className="chip"
              href={committeesHref(c, latest)}
              data-on={c === congress || undefined}
              aria-current={c === congress ? "true" : undefined}
            >
              {ordinal(c)} Congress
            </Link>
          ))}
        </div>
      ) : null}
    </>
  );

  if (!list) {
    return (
      <>
        {header}
        <p className="note">This information isn&apos;t available right now. Try again in a few minutes.</p>
      </>
    );
  }
  if (list.state === "not_ready" || list.committees.length === 0) {
    return (
      <>
        {header}
        <p className="note" role="status" style={{ marginTop: 18 }}>
          Committees will appear after the next overnight update. Meanwhile each bill&apos;s page lists the committees it was referred to.
        </p>
      </>
    );
  }

  const { snapshots, counts } = list;
  // The stints read holds every stint begun by the snapshot day; the list shows the running ones.
  const rosters = runningRosters(rostersByCode(list.stints, list.members, snapshots.latest, snapshots.first));
  const tree = committeeTree(list.committees);
  const independent = list.stints.length > 0 && [...rosters.values()].some((r) => r.some((m) => m.affiliation && m.affiliation.party !== m.affiliation.caucus));
  const href = (code: string) => committeeHref(code, { congress }, latest);

  return (
    <>
      {header}
      {snapshots.latest ? (
        <p className="note" style={{ marginTop: 18 }}>
          Rosters as of {dayDate(snapshots.latest)}, from the{" "}
          <a href="https://github.com/unitedstates/congress-legislators">congress-legislators</a> project.{" "}
          {snapshots.first ? <>Assignments recorded from {dayDate(snapshots.first)}. </> : null}
          <Link href="/methodology#committee-history">How rosters are kept</Link>
        </p>
      ) : (
        <p className="note" role="status" style={{ marginTop: 18 }}>
          Rosters for the {ordinal(congress)} Congress aren&apos;t published yet; members appear here once they are.
          {congress > 119 ? (
            <>
              {" "}
              The <Link href={committeesHref(congress - 1, latest)}>{ordinal(congress - 1)} Congress&apos;s committees</Link> are still here.
            </>
          ) : null}
        </p>
      )}
      {load && load.unfinished ? (
        <p className="note">The site is still adding this Congress&apos;s bills, so the bill counts may be incomplete.</p>
      ) : null}
      {!counts ? <p className="note">Bill counts aren&apos;t available yet.</p> : null}
      {list.capped ? <p className="note">Only part of the list could be read; some committees or members may be missing.</p> : null}

      <JumpLinks links={COMMITTEE_CHAMBERS.filter((ch) => tree[ch].length > 0).map((ch) => ({ href: `#${ch}`, label: CHAMBER_HEADINGS[ch] }))} />

      {COMMITTEE_CHAMBERS.filter((ch) => tree[ch].length > 0).map((ch) => (
        <section key={ch} id={ch} className="sec" aria-labelledby={`h-${ch}`}>
          <h2 id={`h-${ch}`}>{CHAMBER_HEADINGS[ch]}</h2>
          <ul className="clist">
            {tree[ch].map((node) => (
              <Committee
                key={node.committee.code}
                c={node.committee}
                subs={node.subcommittees}
                rosters={rosters}
                counts={counts}
                href={href}
                hasRosters={!!snapshots.latest}
              />
            ))}
          </ul>
        </section>
      ))}

      <div className="note" style={{ marginTop: 18 }}>
        {independent ? <p className="note">* Counted with the party they caucus with: independents are marked I*.</p> : null}
        <p className="note">
          Party split counts each committee&apos;s current members by the party they caucus with; ex officio members aren&apos;t counted. Bills referred
          counts the {ordinal(congress)} Congress&apos;s bills referred to the committee or subcommittee itself; a committee&apos;s count doesn&apos;t
          include its subcommittees&apos;.{" "}
          <Link href="/methodology#committees">About committee data</Link>
        </p>
      </div>
    </>
  );
}

/**
 * A committee's bills in a few words: bills referred to it, or, where it has activity but no
 * referrals (a subcommittee holding hearings, a committee reporting an original measure), the bills
 * with any activity, so it never reads "0 bills referred" beside activity. A code with no activity
 * at all says nothing for a subcommittee and "No bills referred" for a committee.
 */
function billsText(c: BillCounts | undefined, counts: Map<string, BillCounts> | null, full: boolean): string | null {
  if (!counts) return null;
  const n = (k: number, what: string) => `${k.toLocaleString("en-US")} ${k === 1 ? "bill" : "bills"} ${what}`;
  if (c && c.referred > 0) return n(c.referred, "referred");
  if (c && c.bills > 0) return n(c.bills, "with committee activity");
  return full ? "No bills referred" : null;
}

function memberText(roster: readonly RosterMember[]): string {
  const n = roster.filter((m) => m.running).length;
  return `${n} ${n === 1 ? "member" : "members"}`;
}

function Committee({
  c,
  subs,
  rosters,
  counts,
  href,
  hasRosters,
}: {
  c: CommitteeCongressRow;
  subs: CommitteeCongressRow[];
  rosters: Map<string, RosterMember[]>;
  counts: Map<string, BillCounts> | null;
  href: (code: string) => string;
  hasRosters: boolean;
}) {
  const roster = rosters.get(c.code) ?? [];
  const bills = billsText(counts?.get(c.code), counts, true);
  return (
    <li>
      <div>
        <Link href={href(c.code)}>
          <b>{c.name}</b>
        </Link>
        {c.type && c.type !== "Standing" ? <span className="pp"> · {c.type}</span> : null}
      </div>
      {hasRosters ? (
        roster.length > 0 ? (
          <>
            <div className="note">
              <LeaderLine leaders={committeeLeaders(roster)} />
            </div>
            <div className="note">
              {memberText(roster)}
              {bills ? ` · ${bills}` : ""}
            </div>
            <PartySplit groups={partySplit(roster)} />
          </>
        ) : (
          <div className="note">
            No roster published{bills ? ` · ${bills}` : ""}
          </div>
        )
      ) : bills ? (
        <div className="note">{bills}</div>
      ) : null}
      {subs.length > 0 ? (
        <details style={{ marginTop: 8 }}>
          <summary className="note" style={{ cursor: "pointer" }}>
            {subs.length} {subs.length === 1 ? "subcommittee" : "subcommittees"}
          </summary>
          <ul className="clist" style={{ marginLeft: 16 }}>
            {subs.map((s) => {
              const r = rosters.get(s.code) ?? [];
              const sb = billsText(counts?.get(s.code), counts, false);
              return (
                <li key={s.code}>
                  <Link href={href(s.code)}>{s.name}</Link>
                  {hasRosters && r.length > 0 ? (
                    <div className="note">
                      <LeaderLine leaders={committeeLeaders(r)} />
                    </div>
                  ) : null}
                  <div className="note">
                    {[hasRosters ? (r.length > 0 ? memberText(r) : "No roster published") : null, sb]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </li>
  );
}

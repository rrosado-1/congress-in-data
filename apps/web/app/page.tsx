import type { Metadata } from "next";
import Link from "next/link";
import { JsonLd } from "@/components/JsonLd";
import { Stamp } from "@/components/Stamp";
import { TallyBar, TallyKey } from "@/components/TallyBar";
import { currentCongress } from "@/lib/congress";
import { billLoad, feedTitles, listFeed, type FeedTitles } from "@/lib/feed";
import {
  countRows,
  dayHeading,
  feedFullText,
  feedHref,
  feedWindow,
  groupByDay,
  newerUntil,
  rangeText,
  rowHref,
  subline,
  tallyLine,
  timeOfDay,
  type FeedChamber,
  type FeedRow,
  type FeedWindow,
} from "@/lib/feed-view";
import { chamberName, ordinal } from "@/lib/format";
import { FullTitle, FullTitleHover, FullTitleScope } from "@/components/FullTitle";
import { ResultMark } from "@/components/ResultMark";
import { passMark, voteOutcome, type PartyTally, type PassMark } from "@/lib/vote-math";
import { HOME_DESCRIPTION, websiteLd } from "@/lib/page-meta";
import { pageMetadata, siteUrl } from "@/lib/site";
import { lastSynced, partyTallies, voteRules, type VoteRule } from "@/lib/votes";

type Search = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  // No title: the layout's default (the site's name) stands.
  return pageMetadata({ description: HOME_DESCRIPTION, path: "/", query: await searchParams });
}

export default async function Home({ searchParams }: { searchParams: Search }) {
  const now = new Date();
  const w = feedWindow(await searchParams, now);
  const congress = currentCongress(now);
  const [page, synced, load] = await Promise.all([listFeed(w), lastSynced(), billLoad(congress)]);
  const ok = page?.state === "ok" ? page : null;
  const voteIds = ok ? ok.rows.filter((r) => r.kind === "vote" && !r.election && r.vote_id).map((r) => r.vote_id!) : [];
  const [{ tallies }, rules, titles] = await Promise.all([
    partyTallies(voteIds),
    voteRules(voteIds),
    ok ? feedTitles(ok.rows) : Promise.resolve<FeedTitles>({ votes: new Map(), bills: new Map() }),
  ]);
  const range = rangeText(w.from, w.until);
  const chip = (label: string, chamber: FeedChamber) => (
    <Link
      key={label}
      className="chip"
      href={feedHref(w, { until: w.until, chamber })}
      data-on={w.chamber === chamber || undefined}
      aria-current={w.chamber === chamber ? "true" : undefined}
    >
      {label}
    </Link>
  );

  return (
    <>
      <JsonLd data={websiteLd(siteUrl())} />
      <Stamp what="Feed" at={synced} />
      <h1>{w.latest ? "This week in Congress" : `Congress, ${range}`}</h1>
      <p className="lede">
        Roll calls, bills reaching a new stage and new bills from both chambers{w.latest ? `, ${range}` : ""}. Newest first; each links to
        its record.
      </p>
      <div className="controls" style={{ margin: "18px 0 6px" }}>
        <div className="chips" role="group" aria-label="Chamber">
          {chip("Both", "all")}
          {chip("House", "house")}
          {chip("Senate", "senate")}
        </div>
      </div>

      {!page ? (
        <p className="note">The database isn&apos;t connected yet.</p>
      ) : page.state === "not_ready" ? (
        <p className="note">The activity feed appears once the site&apos;s database update is applied and the next sync has run.</p>
      ) : (
        <div className="homegrid">
          <section aria-label="Activity">
            <BillLoadNote load={load} congress={congress} />
            {page.rows.some((r) => r.kind === "vote" && (tallies.get(r.vote_id ?? "")?.length ?? 0) > 0) ? <TallyKey /> : null}
            {page.rows.length === 0 ? (
              <p className="note">
                No roll calls, bill steps or new bills{w.chamber === "all" ? "" : ` in the ${chamberName(w.chamber)}`}, {range}.
              </p>
            ) : (
              groupByDay(page.rows).map((d) => (
                <div key={d.day}>
                  <div className="dayh" role="heading" aria-level={2}>
                    {dayHeading(d.day, w.today)}
                  </div>
                  {d.rows.map((r) => (
                    <Item key={r.id} row={r} groups={tallies.get(r.vote_id ?? "") ?? []} rules={rules} congress={congress} titles={titles} />
                  ))}
                </div>
              ))
            )}
            {page.cut ? <p className="note">Only the first {page.rows.length} entries of these days are shown.</p> : null}
            <Pager w={w} olderUntil={page.olderUntil} />
          </section>
          <Side w={w} rows={page.rows} />
        </div>
      )}
    </>
  );
}

function BillLoadNote({ load, congress }: { load: Awaited<ReturnType<typeof billLoad>>; congress: number }) {
  if (!load) return null;
  if (load.stored === 0) {
    return (
      <p className="note">
        The {ordinal(congress)} Congress&apos;s bills are still loading. Roll calls show as they&apos;re published; bills reaching a stage
        and counts of new bills appear once the bill load has stored them.
      </p>
    );
  }
  if (load.unfinished) {
    return <p className="note">The bill load isn&apos;t finished yet, so bill steps and counts of new bills may be incomplete.</p>;
  }
  return null;
}

/** The pass line for a feed vote, or none when its rule couldn't be read. */
function markFor(rule: VoteRule | undefined, chamber: FeedRow["chamber"], groups: PartyTally[]): PassMark | null {
  if (!rule || (chamber !== "house" && chamber !== "senate")) return null;
  return passMark(rule.majority_required, chamber, groups, rule);
}

function Item({ row, groups, rules, congress, titles }: { row: FeedRow; groups: PartyTally[]; rules: Map<string, VoteRule>; congress: number; titles: FeedTitles }) {
  const href = rowHref(row, congress);
  const full = feedFullText(row, {
    voteTitle: row.vote_id ? titles.votes.get(row.vote_id) : null,
    billTitle: row.bill_id ? titles.bills.get(row.bill_id) : null,
  });
  // The row is one link, stretched over it from the headline, so the "…" for the full title can be a
  // button above it (a button can't sit inside a link).
  const sub = (
    <div className="q">
      <FullTitle full={full} pressText>
        {subline(row)}
      </FullTitle>
    </div>
  );
  return (
    <div className="item">
      <div className="when">
        {row.kind === "vote" ? (
          <>
            <b>{row.occurred_at ? timeOfDay(row.occurred_at) : ""}</b>
            <span>
              {row.chamber ? chamberName(row.chamber) : ""} roll call {row.roll_number}
            </span>
          </>
        ) : row.kind === "bill_stage" ? (
          <>
            <b>Bill</b>
            <span>{row.chamber ? chamberName(row.chamber) : "Congress"}</span>
          </>
        ) : (
          <>
            <b>New bills</b>
            <span>{row.chamber ? chamberName(row.chamber) : ""}</span>
          </>
        )}
      </div>
      <div>
        <FullTitleScope enabled={full !== null && (row.kind === "vote" || !!row.title)}>
        <div className="ttl">
          {href ? (
            <Link className="stretch" href={href}>
              <FullTitleHover>{row.headline}</FullTitleHover>
            </Link>
          ) : (
            <FullTitleHover>{row.headline}</FullTitleHover>
          )}
        </div>
        {row.kind === "vote" ? (
          <>
            {sub}
            {groups.length > 0 ? (
              <TallyBar groups={groups} mark={markFor(rules.get(row.vote_id ?? ""), row.chamber, groups)} />
            ) : null}
            <div className="tags">
              {row.nomination ? <span className="nomt">Nomination</span> : null}
              {row.election ? <span>Speaker election</span> : null}
              {groups.length > 0 ? <span className="pt">{tallyLine(groups)}</span> : null}
            </div>
          </>
        ) : row.title ? (
          sub
        ) : null}
        </FullTitleScope>
      </div>
      <div className="res">
        {row.kind === "vote" && !row.election ? (
          <>
            <b>
              <ResultMark outcome={voteOutcome(row.result)} />
              {row.result ?? ""}
            </b>
            {row.yea !== null && row.nay !== null ? (
              <span>
                {row.yea}–{row.nay}
              </span>
            ) : null}
          </>
        ) : row.kind === "bills_introduced" ? (
          <span>{row.bill_count}</span>
        ) : null}
      </div>
    </div>
  );
}

function Pager({ w, olderUntil }: { w: FeedWindow; olderUntil: string | null }) {
  const newer = newerUntil(w);
  if (!newer && !olderUntil) return null;
  return (
    <nav className="pager" aria-label="Days">
      {newer ? <Link href={feedHref(w, { until: newer, chamber: w.chamber })}>Newer</Link> : <span />}
      {olderUntil ? <Link href={feedHref(w, { until: olderUntil, chamber: w.chamber })}>Older</Link> : <span />}
    </nav>
  );
}

function Side({ w, rows }: { w: FeedWindow; rows: FeedRow[] }) {
  const c = countRows(rows);
  return (
    <aside className="side">
      <div className="panel">
        <h3>{w.latest ? "This week" : rangeText(w.from, w.until)}</h3>
        <dl className="kv">
          <dt>Roll calls</dt>
          <dd>{c.votes}</dd>
          <dt>Bills reaching a stage</dt>
          <dd>{c.billSteps}</dd>
          <dt>Bills and resolutions introduced</dt>
          <dd>{c.introduced}</dd>
        </dl>
        <Link className="more" href="/methodology#feed">
          What the feed includes
        </Link>
      </div>
      <div className="panel">
        <Link className="more" href="/votes" style={{ marginTop: 0 }}>
          All roll calls
        </Link>
        <br />
        <Link className="more" href="/bills">
          All bills
        </Link>
      </div>
    </aside>
  );
}

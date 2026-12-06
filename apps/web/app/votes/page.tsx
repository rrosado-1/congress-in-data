import type { Metadata } from "next";
import Link from "next/link";
import { Stamp } from "@/components/Stamp";
import { TallyBar, TallyKey } from "@/components/TallyBar";
import { congressChoices, currentCongress, pickCongress } from "@/lib/congress";
import { listDescription } from "@/lib/page-meta";
import { pageMetadata } from "@/lib/site";
import { chamberName, ordinal, shortDate } from "@/lib/format";
import { Term } from "@/components/Term";
import { VoteName } from "@/components/VoteName";
import { ResultMark } from "@/components/ResultMark";
import {
  candidateRows,
  electionWinner,
  groupName,
  passMark,
  voteOutcome,
} from "@/lib/vote-math";
import {
  isElection,
  lastSynced,
  listVotes,
  PAGE_SIZE,
  type ChamberFilter,
  type NominationFilter,
} from "@/lib/votes";
import { closeReason, tagBySlug, tagsOf, VOTE_TAGS } from "@/lib/vote-tags";

type Search = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Search;
}): Promise<Metadata> {
  // The bare list is canonical; a filtered, sorted, searched or later page is noindex, follow.
  return pageMetadata({
    title: "Votes",
    description: listDescription("votes", currentCongress(new Date())),
    path: "/votes",
    query: await searchParams,
  });
}

function pick<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof value === "string" &&
    (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export default async function VotesPage({
  searchParams,
}: {
  searchParams: Search;
}) {
  const params = await searchParams;
  const now = new Date();
  const congress = pickCongress(params.congress, now);
  const latest = currentCongress(now);
  const chamber = pick<ChamberFilter>(
    params.chamber,
    ["all", "house", "senate"],
    "all",
  );
  const nominations = pick<NominationFilter>(
    params.nominations,
    ["all", "only", "hide"],
    "all",
  );
  const page = Math.max(
    1,
    Math.min(1000, Number.parseInt(String(params.page ?? "1"), 10) || 1),
  );
  const tagDef = tagBySlug(params.tag);
  const tag = tagDef?.slug ?? "any";
  // Close votes are highlighted to stand out from the rest, which means nothing when only close votes are listed.
  const highlightClose = tagDef?.key !== "close";

  const [list, synced] = await Promise.all([
    listVotes(congress, chamber, nominations, page, tagDef),
    lastSynced(),
  ]);
  const href = (change: Record<string, string | number>) => {
    const next = {
      congress,
      chamber,
      nominations,
      tag,
      page: 1,
      ...change,
    } as Record<string, string | number>;
    const q = new URLSearchParams();
    if (Number(next.congress) !== latest)
      q.set("congress", String(next.congress));
    if (next.chamber !== "all") q.set("chamber", String(next.chamber));
    if (next.nominations !== "all")
      q.set("nominations", String(next.nominations));
    if (next.tag !== "any") q.set("tag", String(next.tag));
    if (next.page !== 1) q.set("page", String(next.page));
    const s = q.toString();
    return s ? `/votes?${s}` : "/votes";
  };
  const chip = (
    label: string,
    change: Record<string, string | number>,
    on: boolean,
  ) => (
    <Link
      key={label}
      className="chip"
      href={href(change)}
      data-on={on || undefined}
      aria-current={on ? "true" : undefined}
    >
      {label}
    </Link>
  );

  return (
    <>
      <Stamp what="Votes" at={synced} />
      <h1>Votes</h1>
      <p className="lede">
        Every roll call in the {ordinal(congress)} Congress, newest first. Each
        vote links to its official record.
      </p>
      <div className="controls" style={{ margin: "18px 0" }}>
        {congressChoices(now).length > 1 ? (
          <div className="chips" role="group" aria-label="Congress">
            {congressChoices(now).map((c) =>
              chip(`${ordinal(c)} Congress`, { congress: c }, c === congress),
            )}
          </div>
        ) : null}
        <div className="chips" role="group" aria-label="Chamber">
          {chip("Both", { chamber: "all" }, chamber === "all")}
          {chip("House", { chamber: "house" }, chamber === "house")}
          {chip("Senate", { chamber: "senate" }, chamber === "senate")}
        </div>
        <div className="chips" role="group" aria-label="Nominations">
          {chip("All votes", { nominations: "all" }, nominations === "all")}
          {chip(
            "Nominations only",
            { nominations: "only" },
            nominations === "only",
          )}
          {chip(
            "Hide nominations",
            { nominations: "hide" },
            nominations === "hide",
          )}
        </div>
        <div className="chips" role="group" aria-label="Tags">
          {chip("Any vote", { tag: "any" }, tag === "any")}
          {VOTE_TAGS.map((t) => chip(t.label, { tag: t.slug }, tag === t.slug))}
        </div>
      </div>
      {tagDef ? (
        <p className="note">
          Showing {tagDef.label.toLowerCase()} votes.{" "}
          <Link href={`/methodology#${tagDef.anchor}`}>What counts</Link>.
        </p>
      ) : null}

      {!list ? (
        <p className="note">The database isn&apos;t connected yet.</p>
      ) : tagDef && !list.tagsAvailable ? (
        <p className="note">
          Vote tags appear once the site&apos;s database update is applied.
        </p>
      ) : list.votes.length === 0 ? (
        <p className="note">
          {chamber === "all" &&
          nominations === "all" &&
          tag === "any" &&
          page === 1
            ? `No votes in the ${ordinal(congress)} Congress yet.`
            : "No votes match."}
          {congress === latest &&
          congressChoices(now).includes(congress - 1) ? (
            <>
              {" "}
              <Link href={href({ congress: congress - 1 })}>
                See the {ordinal(congress - 1)} Congress
              </Link>
              .
            </>
          ) : null}
        </p>
      ) : (
        <>
          {list.talliesAvailable ? <TallyKey /> : null}
          <div className="scroll">
            <table className={highlightClose ? "stack hlrows" : "stack"}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th className="l">Vote</th>
                  <th>Result</th>
                  <th>
                    <Term k="independents" align="right">
                      Dem.*
                    </Term>
                  </th>
                  <th>Rep.</th>
                </tr>
              </thead>
              <tbody>
                {list.votes.map((v) => {
                  const groups = list.tallies.get(v.id) ?? [];
                  const g = (c: string) => groups.find((x) => x.caucus === c);
                  const others = groups.filter(
                    (x) => x.caucus !== "D" && x.caucus !== "R",
                  );
                  const yn = (c: string) => {
                    const t = g(c);
                    return t ? `${t.yea}–${t.nay}` : "";
                  };
                  const totals = v.official_totals;
                  const election = isElection(v);
                  const winner = election
                    ? electionWinner(candidateRows([], totals?.candidates))
                    : null;
                  const tagRow = list.tags.get(v.id);
                  // Every row on a tag's own filter carries that tag, so its chip says nothing there.
                  const tags = tagsOf(tagRow).filter(
                    (t) => !tagDef || t.key !== tagDef.key,
                  );
                  return (
                    <tr
                      key={v.id}
                      className={
                        highlightClose && tagRow?.close ? "close" : undefined
                      }
                    >
                      <td data-l="Date" style={{ whiteSpace: "nowrap" }}>
                        <span>
                          {shortDate(v.voted_at)}
                          <br />
                          <span className="note">
                            {chamberName(v.chamber)} roll call {v.roll_number}
                          </span>
                        </span>
                      </td>
                      <td data-l="" className="l">
                        <VoteName v={v} names={list.names} />
                        {v.nomination_ref ? (
                          <div className="note">Nomination</div>
                        ) : null}
                        {election ? (
                          <div className="note">Speaker election</div>
                        ) : null}
                        {others.length > 0 ? (
                          <div className="note">
                            {others
                              .map(
                                (o) =>
                                  `${groupName(o.caucus)} ${o.yea}–${o.nay}`,
                              )
                              .join(" · ")}
                          </div>
                        ) : null}
                        {groups.length > 0 ? (
                          <TallyBar
                            groups={groups}
                            mark={passMark(
                              v.majority_required,
                              v.chamber,
                              groups,
                              v,
                            )}
                          />
                        ) : null}
                        {tags.length > 0 ? (
                          <div className="tags">
                            {tags.map((t) => (
                              <span
                                key={t.key}
                                className={
                                  t.key === "close" ? "closet" : undefined
                                }
                                title={
                                  t.key === "close"
                                    ? (closeReason(tagRow) ?? undefined)
                                    : undefined
                                }
                              >
                                {t.label}
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </td>
                      <td data-l="Result" style={{ whiteSpace: "nowrap" }}>
                        <span>
                          <ResultMark
                            outcome={voteOutcome(
                              v.result,
                              election ? { won: winner !== null } : null,
                            )}
                            election={election}
                          />
                          {election
                            ? winner
                              ? `${winner.candidate} ${winner.total}`
                              : "No winner"
                            : `${v.result ?? ""} ${totals ? `${totals.yea}–${totals.nay}` : ""}`}
                        </span>
                      </td>
                      <td
                        data-l="Dem.* yea–nay"
                        style={{ whiteSpace: "nowrap" }}
                      >
                        {yn("D")}
                      </td>
                      <td
                        data-l="Rep. yea–nay"
                        style={{ whiteSpace: "nowrap" }}
                      >
                        {yn("R")}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!list.talliesAvailable ? (
            <p className="note">
              Party breakdowns appear once the site&apos;s database update is
              applied.
            </p>
          ) : null}
          <nav className="pager" aria-label="Pages">
            {page > 1 ? (
              <Link href={href({ page: page - 1 })}>Newer</Link>
            ) : (
              <span />
            )}
            <span className="note">
              {(page - 1) * PAGE_SIZE + 1}–
              {(page - 1) * PAGE_SIZE + list.votes.length} of {list.total}
            </span>
            {page * PAGE_SIZE < list.total ? (
              <Link href={href({ page: page + 1 })}>Older</Link>
            ) : (
              <span />
            )}
          </nav>
        </>
      )}
    </>
  );
}

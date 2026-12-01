import type { Metadata } from "next";
import Link from "next/link";
import { Stamp } from "@/components/Stamp";
import { TallyBar } from "@/components/TallyBar";
import { chamberName, shortDate } from "@/lib/format";
import { groupName } from "@/lib/vote-math";
import { lastSynced, listVotes, PAGE_SIZE, type ChamberFilter, type NominationFilter } from "@/lib/votes";

export const metadata: Metadata = { title: "Votes" };

type Search = Promise<Record<string, string | string[] | undefined>>;

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export default async function VotesPage({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const chamber = pick<ChamberFilter>(params.chamber, ["all", "house", "senate"], "all");
  const nominations = pick<NominationFilter>(params.nominations, ["all", "only", "hide"], "all");
  const page = Math.max(1, Math.min(1000, Number.parseInt(String(params.page ?? "1"), 10) || 1));

  const [list, synced] = await Promise.all([listVotes(chamber, nominations, page), lastSynced()]);
  const href = (change: Record<string, string | number>) => {
    const next = { chamber, nominations, page: 1, ...change } as Record<string, string | number>;
    const q = new URLSearchParams();
    if (next.chamber !== "all") q.set("chamber", String(next.chamber));
    if (next.nominations !== "all") q.set("nominations", String(next.nominations));
    if (next.page !== 1) q.set("page", String(next.page));
    const s = q.toString();
    return s ? `/votes?${s}` : "/votes";
  };
  const chip = (label: string, change: Record<string, string>, on: boolean) => (
    <Link key={label} className="chip" href={href(change)} data-on={on || undefined} aria-current={on ? "true" : undefined}>
      {label}
    </Link>
  );

  return (
    <>
      <Stamp what="Votes" at={synced} />
      <h1>Votes</h1>
      <p className="lede">Every roll call in the 119th Congress, newest first. Each vote links to its official record.</p>
      <div className="controls" style={{ margin: "18px 0" }}>
        <div className="chips" role="group" aria-label="Chamber">
          {chip("Both", { chamber: "all" }, chamber === "all")}
          {chip("House", { chamber: "house" }, chamber === "house")}
          {chip("Senate", { chamber: "senate" }, chamber === "senate")}
        </div>
        <div className="chips" role="group" aria-label="Nominations">
          {chip("All votes", { nominations: "all" }, nominations === "all")}
          {chip("Nominations only", { nominations: "only" }, nominations === "only")}
          {chip("Hide nominations", { nominations: "hide" }, nominations === "hide")}
        </div>
      </div>

      {!list ? (
        <p className="note">The database isn&apos;t connected yet.</p>
      ) : list.votes.length === 0 ? (
        <p className="note">No votes match.</p>
      ) : (
        <>
          <div className="scroll">
            <table className="stack">
              <thead>
                <tr>
                  <th>Date</th>
                  <th className="l">Vote</th>
                  <th>Result</th>
                  <th>Dem.*</th>
                  <th>Rep.</th>
                </tr>
              </thead>
              <tbody>
                {list.votes.map((v) => {
                  const groups = list.tallies.get(v.id) ?? [];
                  const g = (c: string) => groups.find((x) => x.caucus === c);
                  const others = groups.filter((x) => x.caucus !== "D" && x.caucus !== "R");
                  const yn = (c: string) => {
                    const t = g(c);
                    return t ? `${t.yea}–${t.nay}` : "";
                  };
                  const totals = v.official_totals;
                  return (
                    <tr key={v.id}>
                      <td data-l="Date" style={{ whiteSpace: "nowrap" }}>
                        {shortDate(v.voted_at)}
                        <br />
                        <span className="note">
                          {chamberName(v.chamber)} {v.roll_number}
                        </span>
                      </td>
                      <td data-l="" className="l">
                        <Link href={`/votes/${v.id}`}>{v.title || v.question || `Roll call ${v.roll_number}`}</Link>
                        {v.nomination_ref ? <span className="note"> (nomination)</span> : null}
                        {v.title && v.question ? <div className="note">{v.question}</div> : null}
                        {others.length > 0 ? (
                          <div className="note">
                            {others.map((o) => `${groupName(o.caucus)} ${o.yea}–${o.nay}`).join(" · ")}
                          </div>
                        ) : null}
                        {groups.length > 0 ? <TallyBar groups={groups} /> : null}
                      </td>
                      <td data-l="Result" style={{ whiteSpace: "nowrap" }}>
                        {v.result} {totals ? `${totals.yea}–${totals.nay}` : ""}
                      </td>
                      <td data-l="Dem.* yea–nay" style={{ whiteSpace: "nowrap" }}>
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
          {!list.talliesAvailable ? <p className="note">Party breakdowns appear once the site&apos;s database update is applied.</p> : null}
          <nav className="pager" aria-label="Pages">
            {page > 1 ? <Link href={href({ page: page - 1 })}>Newer</Link> : <span />}
            <span className="note">
              {(page - 1) * PAGE_SIZE + 1}–{(page - 1) * PAGE_SIZE + list.votes.length} of {list.total}
            </span>
            {page * PAGE_SIZE < list.total ? <Link href={href({ page: page + 1 })}>Older</Link> : <span />}
          </nav>
        </>
      )}
    </>
  );
}

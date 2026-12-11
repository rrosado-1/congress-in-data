import type { Metadata } from "next";
import Link from "next/link";
import { JumpLinks } from "@/components/JumpLinks";
import { Stamp } from "@/components/Stamp";
import { subjectHref, topicGroups } from "@/lib/bill-view";
import { topicCounts } from "@/lib/bills";
import { congressChoices, currentCongress, pickCongress } from "@/lib/congress";
import { ordinal } from "@/lib/format";
import { pageMetadata } from "@/lib/site";
import { lastSynced } from "@/lib/votes";

type Search = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  const query = await searchParams;
  const congress = pickCongress(query.congress, new Date());
  return pageMetadata({
    title: "Bills by topic",
    description: `The topics the Congressional Research Service assigns to bills and resolutions of the ${ordinal(congress)} Congress, A to Z, with how many bills carry each.`,
    path: "/bills/topics",
    query,
  });
}

export default async function TopicsPage({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const now = new Date();
  const latest = currentCongress(now);
  const choices = congressChoices(now);
  const congress = pickCongress(params.congress, now);
  const [counts, synced] = await Promise.all([topicCounts(congress), lastSynced()]);
  const groups = counts?.state === "ok" ? topicGroups(counts.topics) : [];

  return (
    <>
      <Stamp what="Bills" at={synced} />
      <h1>Bills by topic</h1>
      <p className="lede">
        The Congressional Research Service tags each bill and resolution with subject terms, from Congress.gov. Each topic opens the{" "}
        {ordinal(congress)} Congress&apos;s bills that carry it. A bill usually has a handful; big bills can have hundreds.
      </p>
      {choices.length > 1 ? (
        <div className="chips" role="group" aria-label="Congress" style={{ marginTop: 18 }}>
          {choices.map((c) => (
            <Link
              key={c}
              className="chip"
              href={c === latest ? "/bills/topics" : `/bills/topics?congress=${c}`}
              data-on={c === congress || undefined}
              aria-current={c === congress ? "true" : undefined}
            >
              {ordinal(c)} Congress
            </Link>
          ))}
        </div>
      ) : null}

      {!counts ? (
        <p className="note">This information isn&apos;t available right now. Try again in a few minutes.</p>
      ) : counts.state === "not_ready" ? (
        <p className="note" role="status">
          Topics are still on their way. Meanwhile every bill is on the <Link href="/bills">bills list</Link>.
        </p>
      ) : (
        <>
          <p className="note" role="status" style={{ marginTop: 14 }}>
            {counts.topics.length.toLocaleString("en-US")} {counts.topics.length === 1 ? "topic" : "topics"}.
            {counts.unread > 0
              ? ` Still reading topics from Congress.gov: ${(counts.total - counts.unread).toLocaleString("en-US")} of ${counts.total.toLocaleString("en-US")} bills so far, so counts will grow.`
              : null}
          </p>
          <JumpLinks links={groups.map((g) => ({ href: `#t-${g.key}`, label: g.letter }))} />
          {groups.map((g) => (
            <section key={g.key} className="sec" aria-labelledby={`t-${g.key}`}>
              <h2 id={`t-${g.key}`}>{g.letter}</h2>
              <ul className="topiclist">
                {g.topics.map((t) => (
                  <li key={t.subject}>
                    <Link href={subjectHref(t.subject, congress, latest)}>{t.subject}</Link> <span className="note">{t.bills.toLocaleString("en-US")}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </>
      )}
    </>
  );
}

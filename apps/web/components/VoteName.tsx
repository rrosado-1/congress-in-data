import Link from "next/link";
import { FullTitle } from "@/components/FullTitle";
import { Explained } from "@/components/Term";
import { billLabel, voteFullText, voteHeadline } from "@/lib/format";
import type { BillTitles } from "@/lib/votes";

interface VoteLike {
  id: string;
  title: string | null;
  question: string | null;
  bill_id: string | null;
  roll_number: number;
}

/**
 * A vote in a list: its short plain heading (linked), then the question ("On Passage") and, when
 * the heading is the bill's name, the bill's number. When the heading was cut or renamed, or only
 * gives a bill's number, its full text is behind a "…" after it (FullTitle): on hover, focus or tap.
 */
export function VoteName({ v, bills, className, question = true }: { v: VoteLike; bills?: BillTitles; className?: string; question?: boolean }) {
  const names = bills?.names;
  const { headline, official } = voteHeadline(v, v.bill_id ? names?.get(v.bill_id) : null);
  const fromBill = v.bill_id && headline === names?.get(v.bill_id) && headline !== (v.title ?? "").trim();
  const number = fromBill && v.bill_id ? billLabel(v.bill_id) : null;
  const q = question && v.question && v.question !== headline ? v.question : null;
  const full = voteFullText(v, { headline, official, lines: [number, q] }, v.bill_id ? bills?.titles.get(v.bill_id) : null);
  return (
    <>
      <span className={className} style={className ? { display: "block" } : undefined}>
        <FullTitle full={full}>
          <Link href={`/votes/${v.id}`}>{headline}</Link>
        </FullTitle>
      </span>
      {number || q ? (
        <div className="note vq">
          {number}
          {number && q ? " · " : null}
          {q ? <Explained text={q} also={v.title} /> : null}
        </div>
      ) : null}
    </>
  );
}

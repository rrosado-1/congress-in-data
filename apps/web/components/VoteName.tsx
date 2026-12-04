import Link from "next/link";
import { Explained } from "@/components/Term";
import { billLabel, voteHeadline } from "@/lib/format";

interface VoteLike {
  id: string;
  title: string | null;
  question: string | null;
  bill_id: string | null;
  roll_number: number;
}

/**
 * A vote in a list: its short plain heading (linked), then the question ("On Passage") and, when
 * the heading is the bill's name, the bill's number. The full official title is the link's tooltip.
 */
export function VoteName({ v, names, className, question = true }: { v: VoteLike; names?: Map<string, string>; className?: string; question?: boolean }) {
  const { headline, official } = voteHeadline(v, v.bill_id ? names?.get(v.bill_id) : null);
  const fromBill = v.bill_id && headline === names?.get(v.bill_id) && headline !== (v.title ?? "").trim();
  const number = fromBill && v.bill_id ? billLabel(v.bill_id) : null;
  const q = question && v.question && v.question !== headline ? v.question : null;
  return (
    <>
      <Link className={className} href={`/votes/${v.id}`} title={official ?? undefined} style={className ? { display: "block" } : undefined}>
        {headline}
      </Link>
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

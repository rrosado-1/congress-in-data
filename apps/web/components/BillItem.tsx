import Link from "next/link";
import type { ReactNode } from "react";
import { FullTitle } from "@/components/FullTitle";
import { MiniTrack } from "@/components/StageTrack";
import { affiliationLabel, affiliationOn, billPath, isBillType, shortTitle, stageTrack, stageText } from "@/lib/bill-view";
import type { BillListRow } from "@/lib/bills";
import { billLabel, dayDate, fullTextBeyond } from "@/lib/format";

/** One bill in a list (/bills, a committee's bills): number, title, sponsor, stage. `children` go under the stage. */
export function BillItem({ b, children }: { b: BillListRow; children?: ReactNode }) {
  const path = billPath(b.id);
  const type = isBillType(b.bill_type) ? b.bill_type : null;
  const sponsor = b.sponsor;
  const party = sponsor ? affiliationLabel(affiliationOn(sponsor, b.introduced_date)) : null;
  return (
    <li className="billrow">
      <div className="bhead">
        {path ? (
          <Link className="bno" href={path}>
            {billLabel(b.id)}
          </Link>
        ) : (
          <b>{billLabel(b.id)}</b>
        )}
        {b.introduced_date ? <span className="note">Introduced {dayDate(b.introduced_date)}</span> : null}
      </div>
      <div className="ttl">
        {b.title ? (
          <FullTitle full={fullTextBeyond([shortTitle(b.title)], [{ text: b.title }])}>{shortTitle(b.title)}</FullTitle>
        ) : (
          <span className="note">No title yet</span>
        )}
      </div>
      <div className="bmeta">
        <span>
          Sponsor:{" "}
          {sponsor ? (
            <>
              {sponsor.first_name} {sponsor.last_name} ({party})
            </>
          ) : (
            "none on record"
          )}
        </span>
        <span>
          {b.cosponsor_count ?? 0} {b.cosponsor_count === 1 ? "cosponsor" : "cosponsors"}
        </span>
        {b.policy_area ? <span>{b.policy_area}</span> : null}
      </div>
      <div className="bstage">
        <span>
          <b>{stageText(b.status_stage, b.status_detail)}</b>
          {b.status_date ? <span className="note"> · {dayDate(b.status_date)}</span> : null}
        </span>
        {type ? <MiniTrack steps={stageTrack(type, b.status_stage, b.title, b.status_detail)} /> : null}
      </div>
      {children}
    </li>
  );
}

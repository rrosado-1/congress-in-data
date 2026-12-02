import type { Metadata } from "next";
import Link from "next/link";
import { MiniTrack } from "@/components/StageTrack";
import { Stamp } from "@/components/Stamp";
import {
  affiliationLabel,
  affiliationOn,
  BILL_STAGE_KEYS,
  BILL_STAGES,
  BILL_TYPE_KEYS,
  BILL_TYPES,
  billListState,
  billPath,
  billsHref,
  isBillType,
  isUnfiltered,
  shortTitle,
  stageTrack,
  stageText,
  type BillListState,
} from "@/lib/bill-view";
import { BILL_PAGE_SIZE, listBills, type BillListRow } from "@/lib/bills";
import { congressChoices, currentCongress, pickCongress } from "@/lib/congress";
import { billLabel, dayDate, ordinal } from "@/lib/format";
import { lastSynced } from "@/lib/votes";

export const metadata: Metadata = { title: "Bills and resolutions" };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function BillsPage({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const now = new Date();
  const latest = currentCongress(now);
  const choices = congressChoices(now);
  const s = billListState(params, pickCongress(params.congress, now));
  const [list, synced] = await Promise.all([listBills(s), lastSynced()]);
  const href = (change: Partial<BillListState>) => billsHref(s, change, latest);
  const chip = (label: string, change: Partial<BillListState>, on: boolean) => (
    <Link key={label} className="chip" href={href(change)} data-on={on || undefined} aria-current={on ? "true" : undefined}>
      {label}
    </Link>
  );

  return (
    <>
      <Stamp what="Bills" at={synced} />
      <h1>Bills and resolutions</h1>
      <p className="lede">
        Every bill and resolution of the {ordinal(s.congress)} Congress from Congress.gov, with the stage each has reached. Newest action first.
      </p>

      {choices.length > 1 ? (
        <div className="chips" role="group" aria-label="Congress" style={{ marginTop: 18 }}>
          {choices.map((c) => chip(`${ordinal(c)} Congress`, { congress: c }, c === s.congress))}
        </div>
      ) : null}

      <form className="filters" method="get" action="/bills" role="search" aria-label="Find bills">
        {s.congress !== latest ? <input type="hidden" name="congress" value={s.congress} /> : null}
        {s.policy ? <input type="hidden" name="policy" value={s.policy} /> : null}
        <label className="q">
          Number or words in the title
          <input className="field" type="search" name="q" defaultValue={s.q} placeholder="H.R. 30, or border security" maxLength={100} />
        </label>
        <label>
          Type
          <select className="field" name="type" defaultValue={s.type}>
            <option value="all">All types</option>
            {BILL_TYPE_KEYS.map((t) => (
              <option key={t} value={t}>
                {BILL_TYPES[t].label} ({BILL_TYPES[t].name})
              </option>
            ))}
          </select>
        </label>
        <label>
          Stage
          <select className="field" name="stage" defaultValue={s.stage}>
            <option value="all">Any stage</option>
            {BILL_STAGE_KEYS.map((k) => (
              <option key={k} value={k}>
                {BILL_STAGES[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Started in
          <select className="field" name="chamber" defaultValue={s.chamber}>
            <option value="all">Either chamber</option>
            <option value="house">House</option>
            <option value="senate">Senate</option>
          </select>
        </label>
        <div className="acts">
          <button className="btn" type="submit">
            Show bills
          </button>
          {!isUnfiltered(s) ? <Link href={billsHref(s, { type: "all", stage: "all", chamber: "all", policy: "", q: "" }, latest)}>Clear</Link> : null}
        </div>
      </form>
      {s.policy ? (
        <div className="chips" style={{ marginBottom: 18 }}>
          <Link className="chip" data-on href={href({ policy: "" })} aria-label={`Policy area: ${s.policy}. Remove this filter`}>
            Policy area: {s.policy} ✕
          </Link>
        </div>
      ) : null}

      {!list ? (
        <p className="note">The database isn&apos;t connected yet.</p>
      ) : list.state === "not_ready" || (list.bills.length === 0 && list.congressTotal === 0) ? (
        <p className="note" role="status">
          Bills for the {ordinal(s.congress)} Congress are still loading from Congress.gov. They&apos;ll appear here as the sync reads them;
          meanwhile every roll call is on the <Link href="/votes">votes list</Link>.
        </p>
      ) : list.bills.length === 0 && s.page > 1 ? (
        <p className="note" role="status">
          No more results. <Link href={href({ page: 1 })}>Back to the first page</Link>
        </p>
      ) : list.bills.length === 0 ? (
        <p className="note" role="status">
          No bills match.{" "}
          {!isUnfiltered(s) ? <Link href={billsHref(s, { type: "all", stage: "all", chamber: "all", policy: "", q: "" }, latest)}>Clear the filters</Link> : null}
        </p>
      ) : (
        <>
          <p className="note" role="status" style={{ marginBottom: 10 }}>
            {list.total.toLocaleString("en-US")} {list.total === 1 ? "bill" : "bills"}
            {isUnfiltered(s) ? "" : " match"}.
          </p>
          <ul className="bills">
            {list.bills.map((b) => (
              <BillItem key={b.id} b={b} />
            ))}
          </ul>
          <nav className="pager" aria-label="Pages">
            {s.page > 1 ? <Link href={href({ page: s.page - 1 })}>Previous</Link> : <span />}
            <span className="note">
              {((s.page - 1) * BILL_PAGE_SIZE + 1).toLocaleString("en-US")}–{((s.page - 1) * BILL_PAGE_SIZE + list.bills.length).toLocaleString("en-US")} of{" "}
              {list.total.toLocaleString("en-US")}
            </span>
            {s.page * BILL_PAGE_SIZE < list.total ? <Link href={href({ page: s.page + 1 })}>Next</Link> : <span />}
          </nav>
        </>
      )}
    </>
  );
}

function BillItem({ b }: { b: BillListRow }) {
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
      <div className="ttl">{shortTitle(b.title) || <span className="note">No title yet</span>}</div>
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
    </li>
  );
}

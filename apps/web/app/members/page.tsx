import type { Metadata } from "next";
import Link from "next/link";
import { MemberPhoto } from "@/components/MemberPhoto";
import { Stamp } from "@/components/Stamp";
import { affiliationLabel } from "@/lib/bill-view";
import { congressChoices, currentCongress, pickCongress } from "@/lib/congress";
import { listDescription } from "@/lib/page-meta";
import { pageMetadata } from "@/lib/site";
import { chamberName, dayDate, ordinal } from "@/lib/format";
import {
  buildMemberRows,
  count,
  filterMembers,
  isUnfilteredMembers,
  MAX_NAME_SEARCH,
  MEMBER_SORTS,
  memberHref,
  memberListState,
  membersHref,
  nominationsParam,
  percent,
  seatText,
  sortMembers,
  type MemberListRow,
  type MemberListState,
  type MemberSort,
} from "@/lib/member-stats";
import { listCongressMembers } from "@/lib/members";
import { STATE_NAMES } from "@/lib/states";
import { easternToday } from "@/lib/feed-view";
import { lastSynced } from "@/lib/votes";

type Search = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  // The bare list is canonical; a filtered, sorted, searched or later page is noindex, follow.
  return pageMetadata({ title: "Members", description: listDescription("members", currentCongress(new Date())), path: "/members", query: await searchParams });
}

const STATES = Object.entries(STATE_NAMES).sort((a, b) => a[1].localeCompare(b[1]));

export default async function MembersPage({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const now = new Date();
  const latest = currentCongress(now);
  const choices = congressChoices(now);
  const s = memberListState(params, pickCongress(params.congress, now));
  const [data, synced] = await Promise.all([listCongressMembers(s.congress), lastSynced()]);
  const href = (change: Partial<MemberListState>) => membersHref(s, change, latest);
  const chip = (label: string, change: Partial<MemberListState>, on: boolean) => (
    <Link key={label} className="chip" href={href(change)} data-on={on || undefined} aria-current={on ? "true" : undefined}>
      {label}
    </Link>
  );

  const statsReady = !!data && data.unity.state === "ok" && data.missed.state === "ok";
  const all = data
    ? buildMemberRows({
        congress: s.congress,
        members: data.members,
        unity: data.unity.state === "ok" ? data.unity.rows : [],
        missed: data.missed.state === "ok" ? data.missed.rows : [],
        includeNominations: s.nominations,
        today: easternToday(now),
      })
    : [];
  const rows = sortMembers(filterMembers(all, s), s.sort);
  const showChamber = s.chamber === "all";
  const marks = {
    speaker: rows.some((r) => r.missed.kind === "only_when_voting"),
    partial: rows.some((r) => r.missed.kind === "rate" && r.missed.partial),
    independent: rows.some((r) => r.affiliation && r.affiliation.party !== r.affiliation.caucus),
    changed: rows.some((r) => r.changedCaucus),
  };

  return (
    <>
      <Stamp what="Votes" at={synced} />
      <h1>Members</h1>
      <p className="lede">
        Everyone who served in the {ordinal(s.congress)} Congress, with how often they voted with their party and how many roll calls they missed.
      </p>

      {choices.length > 1 ? (
        <div className="chips" role="group" aria-label="Congress" style={{ marginTop: 18 }}>
          {choices.map((c) => chip(`${ordinal(c)} Congress`, { congress: c }, c === s.congress))}
        </div>
      ) : null}

      <form className="filters" method="get" action="/members" role="search" aria-label="Find members">
        {s.congress !== latest ? <input type="hidden" name="congress" value={s.congress} /> : null}
        {nominationsParam(s.nominations) ? <input type="hidden" name="nominations" value={nominationsParam(s.nominations)!} /> : null}
        <label className="q">
          Name
          <input className="field" type="search" name="q" defaultValue={s.q} placeholder="Last or full name" maxLength={MAX_NAME_SEARCH} />
        </label>
        <label>
          Chamber
          <select className="field" name="chamber" defaultValue={s.chamber}>
            <option value="all">Both chambers</option>
            <option value="house">House</option>
            <option value="senate">Senate</option>
          </select>
        </label>
        <label>
          Party
          <select className="field" name="party" defaultValue={s.party}>
            <option value="all">All parties</option>
            <option value="D">Democrats*</option>
            <option value="R">Republicans*</option>
            <option value="I">Independents with no caucus</option>
          </select>
        </label>
        <label>
          State
          <select className="field" name="state" defaultValue={s.state}>
            <option value="">All states</option>
            {STATES.map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Sort by
          <select className="field" name="sort" defaultValue={s.sort}>
            {(Object.keys(MEMBER_SORTS) as MemberSort[]).map((k) => (
              <option key={k} value={k}>
                {MEMBER_SORTS[k]}
              </option>
            ))}
          </select>
        </label>
        <div className="acts">
          <button className="btn" type="submit">
            Show members
          </button>
          {!isUnfilteredMembers(s) ? <Link href={href({ chamber: "all", party: "all", state: "", q: "" })}>Clear</Link> : null}
        </div>
      </form>
      <div className="chips" role="group" aria-label="Senate nomination votes" style={{ marginBottom: 6 }}>
        {chip("Leave out nomination votes", { nominations: false }, !s.nominations)}
        {chip("Count nomination votes", { nominations: true }, s.nominations)}
      </div>
      <p className="note" style={{ marginBottom: 18 }}>
        Party unity and votes against the party leave out Senate votes on nominations unless you count them.{" "}
        <Link href="/methodology#nomination-switch">Why</Link>
      </p>

      {!data ? (
        <p className="note">The database isn&apos;t connected yet.</p>
      ) : all.length === 0 ? (
        <p className="note" role="status">
          No members of the {ordinal(s.congress)} Congress on record yet.
        </p>
      ) : (
        <>
          {!statsReady ? (
            <p className="note" role="status">
              Party unity and missed votes appear once the site&apos;s database update is applied and the next sync has run.
            </p>
          ) : null}
          {data.capped ? <p className="note">Only part of the list could be read; some members may be missing.</p> : null}
          {rows.length === 0 ? (
            <p className="note" role="status">
              No members match. <Link href={href({ chamber: "all", party: "all", state: "", q: "" })}>Clear the filters</Link>
            </p>
          ) : (
            <>
              <p className="note" role="status" style={{ marginBottom: 10 }}>
                {count(rows.length, "member")}
                {isUnfilteredMembers(s) ? "" : " match"}.
                {rows.some((r) => r.joined || r.left) ? " The count includes members who left or joined mid-term, so it can be more than the number of seats." : ""}
              </p>
              <div className="scroll">
                <table className="stack">
                  <thead>
                    <tr>
                      <th className="l">Member</th>
                      {showChamber ? <th>Chamber</th> : null}
                      <th>
                        <Link href="/methodology#unity-score">Party unity</Link>
                      </th>
                      <th>
                        <Link href="/methodology#against-party">Votes against party</Link>
                      </th>
                      <th>
                        <Link href="/methodology#missed-votes">Missed votes</Link>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <Row key={`${r.bioguide_id}-${r.chamber}`} r={r} showChamber={showChamber} statsReady={statsReady} nominations={s.nominations} />
                    ))}
                  </tbody>
                </table>
              </div>
              <Legend marks={marks} />
            </>
          )}
        </>
      )}
    </>
  );
}

function Row({ r, showChamber, statsReady, nominations }: { r: MemberListRow; showChamber: boolean; statsReady: boolean; nominations: boolean }) {
  const u = r.unity;
  const m = r.missed;
  return (
    <tr>
      <td data-l="" className="l">
        <div className="mcell">
          <MemberPhoto url={r.photo} first={r.initials[0]} last={r.initials[1]} size="sm" />
          <div>
            <Link href={memberHref(r.bioguide_id, nominations)}>{r.name}</Link> <span className="note">{affiliationLabel(r.affiliation)}</span>
            <div className="note">
              {seatText(r.chamber, r.state, r.district)}
              {r.changedCaucus ? " · changed caucus§" : ""}
              {r.joined ? ` · joined ${dayDate(r.joined)}` : ""}
              {r.left ? ` · left ${dayDate(r.left)}` : ""}
            </div>
          </div>
        </div>
      </td>
      {showChamber ? <td data-l="Chamber">{chamberName(r.chamber)}</td> : null}
      <td data-l="Party unity" style={{ whiteSpace: "nowrap" }}>
        {!statsReady ? "–" : u && u.score !== null ? (
          <div>
            {percent(u.score)}
            <div className="note">of {count(u.withParty + u.againstParty, "vote")}</div>
          </div>
        ) : (
          <span className="note">{r.group === "I" ? "No party side" : "–"}</span>
        )}
      </td>
      <td data-l="Votes against party">{!statsReady ? "–" : u ? u.againstParty.toLocaleString("en-US") : <span className="note">–</span>}</td>
      <td data-l="Missed votes" style={{ whiteSpace: "nowrap" }}>
        {!statsReady ? (
          "–"
        ) : m.kind === "rate" ? (
          <div>
            {percent(m.rate)}
            {m.partial ? "‡" : ""}
            <div className="note">
              {m.missed.toLocaleString("en-US")} of {count(m.rollCalls, "roll call")}
            </div>
          </div>
        ) : m.kind === "only_when_voting" ? (
          <span className="note">Not shown†</span>
        ) : (
          <span className="note">–</span>
        )}
      </td>
    </tr>
  );
}

function Legend({ marks }: { marks: { speaker: boolean; partial: boolean; independent: boolean; changed: boolean } }) {
  return (
    <div className="note" style={{ marginTop: 12 }}>
      {marks.independent ? <p className="note">* An independent counted with the party they caucus with (I*).</p> : null}
      {marks.speaker ? (
        <p className="note">
          † The House record lists the Speaker only on roll calls the Speaker votes in, so it can&apos;t show missed votes. <Link href="/methodology#speaker">More</Link>
        </p>
      ) : null}
      {marks.partial ? (
        <p className="note">
          ‡ Counted only over the roll calls the record lists them on: delegates and the Resident Commissioner may vote only on some House roll calls.{" "}
          <Link href="/methodology#delegates">More</Link>
        </p>
      ) : null}
      {marks.changed ? <p className="note">§ Counted with each party for the votes cast while in it; the member&apos;s page shows both.</p> : null}
      <p className="note">
        Party unity: how often the member voted with their own party on <Link href="/methodology#party-unity">party unity votes</Link>, where most
        Democrats and most Republicans voted on opposite sides. Independents with no caucus aren&apos;t part of either side, so they have no score.
        Missed votes count every roll call while the member served.
      </p>
      <p className="note">Photos are Congress.gov&apos;s, with each one&apos;s credit on the member&apos;s page.</p>
    </div>
  );
}

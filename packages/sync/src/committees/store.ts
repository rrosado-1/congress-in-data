/**
 * Writes one night's committee data in one transaction: the committees' current records, their
 * names for the current Congress, and (when the roster is accepted) the membership stints and the
 * snapshot. Visitors see the night before's data or this night's, never a mix.
 *
 * Rows go to Postgres as one JSON parameter per statement (jsonb_to_recordset), so a write is a
 * handful of statements whatever the roster's size.
 */
import type { Queryable, Sql } from "../db.js";
import { mergeCommittees, type CommitteeRecord, type MergedCommittees } from "./names.js";
import type { CommitteeTitle, CongressGovCommittee, LegislatorsCommittee, RosterEntry } from "./parse.js";
import { changeoverDay, decideRoster, dedupeRoster, planStints, type GateDecision, type RosterRow, type StintPlan, type StoredStint } from "./stints.js";

export interface CommitteeWriteInput {
  congress: number;
  /** YYYY-MM-DD (UTC). */
  today: string;
  /**
   * Congress.gov's lists; null when they couldn't be read tonight. Then the names stored for the
   * Congress from Congress.gov stand in for them, congress-legislators names only codes not stored
   * yet, and no committee is marked as no longer current (the night can't tell). When some
   * chambers' lists were read and others aren't listed yet (January), only committees of the
   * chambers read can be marked (see goneChambers).
   */
  congressGov: readonly CongressGovCommittee[] | null;
  legislators: readonly LegislatorsCommittee[];
  roster: readonly RosterEntry[];
  /** sha256 (hex) of committee-membership-current.json as read. */
  membershipHash: string;
}

export interface RosterOutcome {
  written: boolean;
  /** Why not, when not written. */
  reason?: "empty_roster" | "roster_not_published";
  /** The Congress's first roster, held to the every-member-serving gate. */
  gated?: boolean;
  /** Entries in the file. */
  entries: number;
  /** Entries listing a committee and member twice (the first is kept). */
  duplicates: number;
  /** Members the roster names that members doesn't hold (or holds only as a stub): skipped. */
  unknownMembers: number;
  unknownMemberIds: string[];
  /** Committee codes the roster names that neither committee list has: skipped. */
  unknownCommittees: number;
  unknownCommitteeCodes: string[];
  /** Members with no term covering today: skipped (on a held roster, those that held it are endedAtChangeover). */
  notServing: number;
  notServingIds: string[];
  /** Of those, members whose latest term ended at this Congress's changeover: they hold a new Congress's first roster back. */
  endedAtChangeover: number;
  endedAtChangeoverIds: string[];
  /**
   * Set when the new Congress's first roster was written past the gate's cutoff day though the
   * file still named members who left at the changeover (they were left out). The health check
   * reports it.
   */
  warning?: "gate_cutoff_passed";
}

export interface StintCounts {
  running: number;
  started: number;
  ended: number;
  changed: number;
  reverted: number;
  removed: number;
  /** On a second run the same day, stints an earlier run today ended that carry on. */
  resumed: number;
}

export interface CommitteeWriteResult {
  congress: number;
  today: string;
  roster: RosterOutcome;
  /** Where Congress.gov's names came from: tonight's lists, or the stored ones when the lists failed. */
  namesFrom: "congress_gov" | "stored";
  /** Committee records written for the Congress, and the codes whose committees or name rows changed. */
  committees: number;
  changedCommittees: string[];
  /** Codes no longer listed by the current sources (is_current set to false). */
  noLongerCurrent: string[];
  onlyInCongressGov: string[];
  onlyInLegislators: string[];
  parentsDropped: string[];
  stints?: StintCounts;
  /** Committees and members whose assignments changed (for cache tags). */
  rosterChangedCommittees: string[];
  rosterChangedMembers: string[];
}

const LIST = 20;
/**
 * A JSON parameter, sent as text and cast with ::text::jsonb. With a bare ::jsonb, postgres.js
 * learns the parameter is jsonb and stringifies the string again, so Postgres gets a JSON string
 * scalar ("cannot extract elements from a scalar"); PGlite, used in the tests, doesn't show this.
 */
const json = (value: unknown) => JSON.stringify(value);

/** Of the given members, those whose latest term ended on `day` (the changeover). */
async function endedOn(tx: Queryable, ids: string[], day: string): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await tx<{ bioguide_id: string }[]>`
    select bioguide_id from terms
    where bioguide_id in (select jsonb_array_elements_text(${json(ids)}::text::jsonb))
    group by bioguide_id
    having max(end_date) = ${day}::date
    order by bioguide_id`;
  return rows.map((r) => r.bioguide_id);
}

/** Bioguide IDs from the list that members holds (not as stubs), and of those, the ones serving on `day`. */
async function memberStatus(tx: Queryable, ids: string[], day: string): Promise<{ known: Set<string>; serving: Set<string> }> {
  if (ids.length === 0) return { known: new Set(), serving: new Set() };
  const known = await tx<{ bioguide_id: string }[]>`
    select bioguide_id from members
    where not is_stub and bioguide_id in (select jsonb_array_elements_text(${json(ids)}::text::jsonb))`;
  const serving = await tx<{ bioguide_id: string }[]>`
    select distinct bioguide_id from terms
    where bioguide_id in (select jsonb_array_elements_text(${json(ids)}::text::jsonb))
      and start_date <= ${day}::date and (end_date is null or end_date > ${day}::date)`;
  return { known: new Set(known.map((r) => r.bioguide_id)), serving: new Set(serving.map((r) => r.bioguide_id)) };
}

/**
 * The names stored for a Congress from Congress.gov, as its list would give them, for committees
 * still current only: one an earlier night marked as no longer current (no source listed it) stays
 * ended, rather than coming back on a night Congress.gov's list can't be read. If a current source
 * lists it again, it comes back through that source, as on any night.
 */
async function storedCongressGovNames(tx: Queryable, congress: number): Promise<CongressGovCommittee[]> {
  const rows = await tx<{ code: string; chamber: CongressGovCommittee["chamber"]; name: string; type: string | null; parent_code: string | null }[]>`
    select cc.code, cc.chamber, cc.name, cc.type, cc.parent_code from committee_congresses cc
    join committees c on c.code = cc.code
    where cc.congress = ${congress} and cc.name_source = 'congress_gov' and c.is_current order by cc.code`;
  return rows.map((r) => ({ code: r.code, chamber: r.chamber, name: r.name, type: r.type, parentCode: r.parent_code, listed: true }));
}

/** The chambers whose Congress.gov names are stored for a Congress: lists Congress.gov has given before. */
export async function storedListChambers(sql: Queryable, congress: number): Promise<Set<string>> {
  const rows = await sql<{ chamber: string }[]>`
    select distinct chamber from committee_congresses where congress = ${congress} and name_source = 'congress_gov'`;
  return new Set(rows.map((r) => r.chamber));
}

/**
 * The chambers in which a committee no source lists tonight is marked as no longer current: those
 * whose Congress.gov list was read tonight and listed at least one committee. A chamber Congress.gov
 * doesn't list yet (a new Congress in January) or whose list failed tells nothing about its
 * committees, so they keep their state until its list is read. So congress-legislators' file
 * alone never ends a committee, as on a night with no Congress.gov lists at all (the fallback);
 * this applies that rule chamber by chamber.
 */
export function goneChambers(congressGov: readonly CongressGovCommittee[] | null): string[] {
  if (congressGov === null) return [];
  return [...new Set(congressGov.filter((c) => c.listed).map((c) => c.chamber))].sort();
}

async function writeCommittees(tx: Queryable, congress: number, records: CommitteeRecord[], chambers: readonly string[]): Promise<{ changed: string[]; noLongerCurrent: string[] }> {
  if (records.length === 0) return { changed: [], noLongerCurrent: [] };
  const rows = json(
    records.map((r) => ({ code: r.code, chamber: r.chamber, name: r.name, parent_code: r.parentCode, url: r.url, type: r.type, jurisdiction: r.jurisdiction, name_source: r.nameSource })),
  );
  const current = await tx<{ code: string }[]>`
    insert into committees (code, chamber, name, parent_code, url, type, jurisdiction, is_current, updated_at)
    select x.code, x.chamber, x.name, x.parent_code, x.url, x.type, x.jurisdiction, true, now()
    from jsonb_to_recordset(${rows}::text::jsonb) as x(code text, chamber text, name text, parent_code text, url text, type text, jurisdiction text)
    on conflict (code) do update set
      chamber = excluded.chamber, name = excluded.name, parent_code = excluded.parent_code,
      url = coalesce(excluded.url, committees.url), type = coalesce(excluded.type, committees.type),
      jurisdiction = coalesce(excluded.jurisdiction, committees.jurisdiction), is_current = true, updated_at = now()
    where (committees.chamber, committees.name, committees.parent_code, committees.url, committees.type, committees.jurisdiction, committees.is_current)
      is distinct from (excluded.chamber, excluded.name, excluded.parent_code, coalesce(excluded.url, committees.url),
                        coalesce(excluded.type, committees.type), coalesce(excluded.jurisdiction, committees.jurisdiction), true)
    returning code`;
  const named = await tx<{ code: string }[]>`
    insert into committee_congresses (congress, code, chamber, name, type, parent_code, name_source, updated_at)
    select ${congress}::smallint, x.code, x.chamber, x.name, x.type, x.parent_code, x.name_source, now()
    from jsonb_to_recordset(${rows}::text::jsonb) as x(code text, chamber text, name text, type text, parent_code text, name_source text)
    on conflict (congress, code) do update set
      chamber = excluded.chamber, name = excluded.name, type = excluded.type, parent_code = excluded.parent_code,
      name_source = excluded.name_source, updated_at = now()
    where (committee_congresses.chamber, committee_congresses.name, committee_congresses.type, committee_congresses.parent_code, committee_congresses.name_source)
      is distinct from (excluded.chamber, excluded.name, excluded.type, excluded.parent_code, excluded.name_source)
    returning code`;
  const gone =
    chambers.length > 0
      ? await tx<{ code: string }[]>`
          update committees set is_current = false, updated_at = now()
          where is_current
            and chamber in (select jsonb_array_elements_text(${json(chambers)}::text::jsonb))
            and code not in (select jsonb_array_elements_text(${json(records.map((r) => r.code))}::text::jsonb))
          returning code`
      : [];
  const noLongerCurrent = gone.map((r) => r.code).sort();
  const changed = [...new Set([...current.map((r) => r.code), ...named.map((r) => r.code), ...noLongerCurrent])].sort();
  return { changed, noLongerCurrent };
}

interface StintRow {
  committee_code: string;
  bioguide_id: string;
  side: "majority" | "minority" | null;
  rank: number | null;
  title: CommitteeTitle | null;
  first_seen: string;
  last_seen: string;
}

const toStint = (r: StintRow): StoredStint => ({
  committeeCode: r.committee_code,
  bioguideId: r.bioguide_id,
  side: r.side,
  rank: r.rank === null ? null : Number(r.rank),
  title: r.title,
  firstSeen: r.first_seen,
  lastSeen: r.last_seen,
});

async function writeStints(tx: Queryable, congress: number, today: string, roster: RosterRow[], hash: string): Promise<{ plan: StintPlan; counts: StintCounts }> {
  const [days] = await tx<{ open_day: string | null; previous_day: string | null }[]>`
    select (select max(read_on)::text from committee_snapshots where congress = ${congress}) as open_day,
           (select max(read_on)::text from committee_snapshots where congress = ${congress} and read_on < ${today}::date) as previous_day`;
  const openDay = days?.open_day ?? null;
  const previousDay = days?.previous_day ?? null;
  const running: StoredStint[] =
    openDay === null
      ? []
      : (
          await tx<StintRow[]>`
            select committee_code, bioguide_id, side, rank, title, first_seen::text as first_seen, last_seen::text as last_seen
            from committee_members where congress = ${congress} and last_seen = ${openDay}::date`
        ).map(toStint);
  // On a second run the same day, the stints an earlier run today ended (last seen the day before)
  // too, so a member that run missed and this one lists again keeps their stint (stints.ts).
  const endedToday: StoredStint[] =
    openDay === today && previousDay !== null
      ? (
          await tx<StintRow[]>`
            select committee_code, bioguide_id, side, rank, title, first_seen::text as first_seen, last_seen::text as last_seen
            from committee_members where congress = ${congress} and last_seen = ${previousDay}::date`
        ).map(toStint)
      : [];
  const plan = planStints({ running, roster, today, openDay, previousDay, endedToday });

  const expect = (what: string, got: unknown[], want: number) => {
    if (got.length !== want) throw new Error(`committee stints: ${what} touched ${got.length} rows, expected ${want}; nothing was written`);
  };
  if (plan.remove.length > 0) {
    const removed = await tx`
      delete from committee_members m
      using jsonb_to_recordset(${json(plan.remove.map((r) => ({ committee_code: r.committeeCode, bioguide_id: r.bioguideId, first_seen: r.firstSeen })))}::text::jsonb)
        as x(committee_code text, bioguide_id text, first_seen date)
      where m.congress = ${congress} and m.committee_code = x.committee_code and m.bioguide_id = x.bioguide_id and m.first_seen = x.first_seen
      returning 1`;
    expect("removing", removed, plan.remove.length);
  }
  if (plan.revert.length > 0) {
    const reverted = await tx`
      update committee_members m set last_seen = x.last_seen
      from jsonb_to_recordset(${json(plan.revert.map((r) => ({ committee_code: r.committeeCode, bioguide_id: r.bioguideId, first_seen: r.firstSeen, last_seen: r.lastSeen })))}::text::jsonb)
        as x(committee_code text, bioguide_id text, first_seen date, last_seen date)
      where m.congress = ${congress} and m.committee_code = x.committee_code and m.bioguide_id = x.bioguide_id and m.first_seen = x.first_seen
      returning 1`;
    expect("reverting", reverted, plan.revert.length);
  }
  if (plan.extend.length > 0) {
    const extended = await tx`
      update committee_members m set last_seen = ${today}::date, side = x.side, rank = x.rank, title = x.title
      from jsonb_to_recordset(${json(plan.extend.map((r) => ({ committee_code: r.committeeCode, bioguide_id: r.bioguideId, first_seen: r.firstSeen, side: r.side, rank: r.rank, title: r.title })))}::text::jsonb)
        as x(committee_code text, bioguide_id text, first_seen date, side text, rank smallint, title text)
      where m.congress = ${congress} and m.committee_code = x.committee_code and m.bioguide_id = x.bioguide_id and m.first_seen = x.first_seen
      returning 1`;
    expect("extending", extended, plan.extend.length);
  }
  if (plan.insert.length > 0) {
    await tx`
      insert into committee_members (congress, committee_code, bioguide_id, side, rank, title, first_seen, last_seen)
      select ${congress}::smallint, x.committee_code, x.bioguide_id, x.side, x.rank, x.title, ${today}::date, ${today}::date
      from jsonb_to_recordset(${json(plan.insert.map((r) => ({ committee_code: r.committeeCode, bioguide_id: r.bioguideId, side: r.side, rank: r.rank, title: r.title })))}::text::jsonb)
        as x(committee_code text, bioguide_id text, side text, rank smallint, title text)`;
  }
  const assignments = plan.extend.length + plan.insert.length;
  await tx`
    insert into committee_snapshots (congress, read_on, read_at, committees, members, assignments, file_hash)
    values (${congress}, ${today}::date, now(), ${new Set(roster.map((r) => r.committeeCode)).size},
            ${new Set(roster.map((r) => r.bioguideId)).size}, ${assignments}, ${hash})
    on conflict (congress, read_on) do update set
      read_at = excluded.read_at, committees = excluded.committees, members = excluded.members,
      assignments = excluded.assignments, file_hash = excluded.file_hash`;
  return {
    plan,
    counts: { running: assignments, started: plan.insert.length, ended: plan.ended.length, changed: plan.changed.length, reverted: plan.revert.length, removed: plan.remove.length, resumed: plan.resumed.length },
  };
}

export async function storeCommittees(sql: Sql, input: CommitteeWriteInput): Promise<CommitteeWriteResult> {
  const { congress, today } = input;
  return sql.begin(async (tx) => {
    const [state] = await tx<{ own: boolean; earlier: boolean }[]>`
      select exists (select 1 from committee_snapshots where congress = ${congress}) as own,
             exists (select 1 from committee_snapshots where congress < ${congress}) as earlier`;

    // The roster, as far as the sources agree: committees one of the lists names, members we hold.
    const { rows: deduped, duplicates } = dedupeRoster(input.roster);
    const congressGov = input.congressGov ?? (await storedCongressGovNames(tx, congress));
    const withLegislators = mergeCommittees(congressGov, input.legislators);
    const knownCodes = new Set(withLegislators.records.map((r) => r.code));
    const unknownCommitteeCodes = [...new Set(deduped.filter((r) => !knownCodes.has(r.committeeCode)).map((r) => r.committeeCode))].sort();
    const ids = [...new Set(deduped.map((r) => r.bioguideId))].sort();
    const { known, serving } = await memberStatus(tx, ids, today);
    const unknownMemberIds = ids.filter((id) => !known.has(id));
    const notServing = ids.filter((id) => known.has(id) && !serving.has(id));
    const endedAtChangeover = await endedOn(tx, notServing, changeoverDay(congress));

    const decision: GateDecision = decideRoster({
      congress,
      today,
      hasOwnSnapshot: Boolean(state?.own),
      hasEarlierSnapshot: Boolean(state?.earlier),
      rosterMembers: ids.length - unknownMemberIds.length,
      notServing,
      endedAtChangeover,
    });
    const roster: RosterOutcome = {
      written: decision.write,
      ...(decision.write ? { gated: decision.gated } : { reason: decision.reason }),
      entries: input.roster.length,
      duplicates,
      unknownMembers: unknownMemberIds.length,
      unknownMemberIds: unknownMemberIds.slice(0, LIST),
      unknownCommittees: unknownCommitteeCodes.length,
      unknownCommitteeCodes: unknownCommitteeCodes.slice(0, LIST),
      notServing: notServing.length,
      notServingIds: notServing.slice(0, LIST),
      endedAtChangeover: endedAtChangeover.length,
      endedAtChangeoverIds: endedAtChangeover.slice(0, LIST),
      ...(decision.write && decision.cutoffPassed ? { warning: "gate_cutoff_passed" as const } : {}),
    };

    // congress-legislators names committees only for a Congress whose roster it's trusted for.
    const merged: MergedCommittees = decision.write ? withLegislators : mergeCommittees(congressGov, null);
    const { changed, noLongerCurrent } = await writeCommittees(tx, congress, merged.records, goneChambers(input.congressGov));

    let stints: { plan: StintPlan; counts: StintCounts } | undefined;
    if (decision.write) {
      const rows = deduped.filter((r) => knownCodes.has(r.committeeCode) && serving.has(r.bioguideId));
      stints = await writeStints(tx, congress, today, rows, input.membershipHash);
    }
    return {
      congress,
      today,
      roster,
      namesFrom: input.congressGov === null ? "stored" : "congress_gov",
      committees: merged.records.length,
      changedCommittees: changed,
      noLongerCurrent,
      onlyInCongressGov: merged.onlyInCongressGov,
      onlyInLegislators: merged.onlyInLegislators,
      parentsDropped: merged.parentsDropped,
      ...(stints ? { stints: stints.counts } : {}),
      rosterChangedCommittees: stints ? [...stints.plan.changedCommittees].sort() : [],
      rosterChangedMembers: stints ? [...stints.plan.changedMembers].sort() : [],
    };
  }) as Promise<CommitteeWriteResult>;
}

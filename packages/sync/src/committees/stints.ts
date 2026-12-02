/**
 * Committee membership over time, from a file that only ever shows today's rosters.
 *
 * congress-legislators' committee-membership-current.json has no dates and no history. Each night
 * the sync compares it with the stints still running and keeps one row per stint
 * (committee_members): the first and last day it saw the member on that roster. A member who stays
 * has last_seen moved to today; one who's gone keeps the last day they were seen; one who comes
 * back gets a new stint. Side, rank and title are kept as last seen. A stint is running when its
 * last_seen is the latest day a roster was written for its Congress (committee_snapshots), so a
 * night whose read failed changes nothing: the next good night carries on from the last one.
 *
 * A second run on the same day (a rerun of the nightly job) replaces the earlier run's view of the
 * day: stints it started and no longer sees are removed, stints it extended and no longer sees go
 * back to the day before, and stints it ended (last seen the day before) that the roster lists
 * again carry on, so a member one run missed isn't split into two stints a day apart.
 *
 * A new Congress (January 3 of an odd year): the file keeps listing the old Congress's rosters
 * until congress-legislators publishes new ones, weeks in. The last roster written before January 3
 * closes the old Congress's stints (nothing is written for it after that). From January 3, a
 * Congress's first roster is held back while the file names a member whose last term ended that
 * January 3 (someone who left with the old Congress: a stale file's signature), until a cutoff
 * day (March 1) after which it's written anyway with a warning. See decideRoster.
 */
import { congressStartYear } from "../normalize.js";
import type { RosterEntry } from "./parse.js";

export type RosterRow = RosterEntry;

export interface StoredStint extends RosterRow {
  firstSeen: string;
  lastSeen: string;
}

export interface ChangedStint extends RosterRow {
  firstSeen: string;
  before: Pick<RosterRow, "side" | "rank" | "title">;
}

export interface StintPlan {
  /** Running stints still on the roster: last_seen becomes today, side, rank and title as given. */
  extend: (RosterRow & { firstSeen: string })[];
  /** New stints, first and last seen today. */
  insert: RosterRow[];
  /**
   * On a second run the same day, stints an earlier run today ended (last seen the day before)
   * that the roster lists again: extended too (they're in `extend`), listed here for the counts.
   */
  resumed: (RosterRow & { firstSeen: string })[];
  /** A second run on the same day that no longer sees a stint seen earlier: last_seen back to the day before. */
  revert: { committeeCode: string; bioguideId: string; firstSeen: string; lastSeen: string }[];
  /** A second run on the same day that no longer sees a stint that started today: removed. */
  remove: { committeeCode: string; bioguideId: string; firstSeen: string }[];
  /** Stints that stopped running (their last_seen stays the last day they were seen). */
  ended: StoredStint[];
  /** Running stints whose side, rank or title changed. */
  changed: ChangedStint[];
  /** Committees and members whose assignments changed (started, ended, or side, rank or title). */
  changedCommittees: Set<string>;
  changedMembers: Set<string>;
}

const key = (r: { committeeCode: string; bioguideId: string }) => `${r.committeeCode}|${r.bioguideId}`;

/** One entry per committee and member, the first the file lists; the rest are counted. */
export function dedupeRoster(roster: readonly RosterRow[]): { rows: RosterRow[]; duplicates: number } {
  const seen = new Set<string>();
  const rows: RosterRow[] = [];
  for (const r of roster) {
    if (seen.has(key(r))) continue;
    seen.add(key(r));
    rows.push(r);
  }
  return { rows, duplicates: roster.length - rows.length };
}

export interface PlanInput {
  /** Stints with last_seen = openDay (the Congress's latest snapshot day); none before the first roster. */
  running: readonly StoredStint[];
  /** Today's roster, one entry per committee and member (dedupeRoster). */
  roster: readonly RosterRow[];
  /** YYYY-MM-DD (UTC) of this run. */
  today: string;
  /** The Congress's latest snapshot day, today itself on a second run the same day; null before the first. */
  openDay: string | null;
  /** The Congress's latest snapshot day before today; null if none. */
  previousDay: string | null;
  /**
   * On a second run the same day (openDay = today): stints with last_seen = previousDay, which an
   * earlier run today ended. One the roster lists again carries on rather than a new stint starting
   * today. Ignored on a first run.
   */
  endedToday?: readonly StoredStint[];
}

export function planStints({ running, roster, today, openDay, previousDay, endedToday = [] }: PlanInput): StintPlan {
  if (openDay !== null && openDay > today) throw new Error(`a roster was written for ${openDay}, after today (${today}); is the clock wrong?`);
  const rerun = openDay === today;
  const plan: StintPlan = { extend: [], insert: [], resumed: [], revert: [], remove: [], ended: [], changed: [], changedCommittees: new Set(), changedMembers: new Set() };
  const mark = (r: { committeeCode: string; bioguideId: string }) => {
    plan.changedCommittees.add(r.committeeCode);
    plan.changedMembers.add(r.bioguideId);
  };
  const open = new Map<string, StoredStint>();
  for (const s of running) {
    if (s.lastSeen !== openDay) throw new Error(`stint ${key(s)} from ${s.firstSeen} isn't running (last seen ${s.lastSeen}, latest roster ${openDay})`);
    if (open.has(key(s))) throw new Error(`two running stints for ${key(s)}`);
    open.set(key(s), s);
  }
  // A stint an earlier run today ended: the roster of the day before listed it, the earlier run's
  // didn't. If this run's roster lists it again, it never left as far as today's last word goes.
  const resumable = new Map<string, StoredStint>();
  if (rerun) {
    for (const s of endedToday) {
      if (previousDay === null || s.lastSeen !== previousDay) throw new Error(`stint ${key(s)} from ${s.firstSeen} wasn't last seen on the previous roster (last seen ${s.lastSeen}, previous roster ${previousDay})`);
      // Already split (by a run before this rule): the running stint carries on, this one stays ended.
      if (open.has(key(s))) continue;
      if (resumable.has(key(s))) throw new Error(`two stints for ${key(s)} last seen ${s.lastSeen}`);
      resumable.set(key(s), s);
    }
  }

  for (const r of roster) {
    const resumed = open.has(key(r)) ? undefined : resumable.get(key(r));
    const stint = open.get(key(r)) ?? resumed;
    if (!stint) {
      plan.insert.push(r);
      mark(r);
      continue;
    }
    open.delete(key(r));
    plan.extend.push({ ...r, firstSeen: stint.firstSeen });
    if (resumed) {
      plan.resumed.push({ ...r, firstSeen: stint.firstSeen });
      mark(r);
    }
    if (stint.side !== r.side || stint.rank !== r.rank || stint.title !== r.title) {
      plan.changed.push({ ...r, firstSeen: stint.firstSeen, before: { side: stint.side, rank: stint.rank, title: stint.title } });
      mark(r);
    }
  }

  for (const s of open.values()) {
    plan.ended.push(s);
    mark(s);
    if (!rerun) continue;
    // Seen by an earlier run today and not now: undo what that run did to it.
    if (s.firstSeen === today) {
      plan.remove.push({ committeeCode: s.committeeCode, bioguideId: s.bioguideId, firstSeen: s.firstSeen });
    } else if (previousDay !== null && previousDay >= s.firstSeen) {
      plan.revert.push({ committeeCode: s.committeeCode, bioguideId: s.bioguideId, firstSeen: s.firstSeen, lastSeen: previousDay });
    } else {
      // Running today and seen before today, so it was on the roster of the day before.
      throw new Error(`stint ${key(s)} from ${s.firstSeen} is running, but no roster was written between then and today`);
    }
  }
  return plan;
}

/** A Congress's first roster is held to the gate while the Congress is younger than this. */
export const NEW_CONGRESS_DAYS = 90;

/** The day a new Congress's first roster stops being held back: March 1 of its first year. */
export function gateCutoff(congress: number): string {
  return `${congressStartYear(congress)}-03-01`;
}

/** January 3 of the Congress's first year: when the old Congress's terms end. */
export function changeoverDay(congress: number): string {
  return `${congressStartYear(congress)}-01-03`;
}

export interface GateInput {
  congress: number;
  /** YYYY-MM-DD (UTC). */
  today: string;
  /** A roster has been written for this Congress already. */
  hasOwnSnapshot: boolean;
  /** Rosters were written for an earlier Congress. */
  hasEarlierSnapshot: boolean;
  /** Distinct members the file names (after leaving out IDs members doesn't hold). */
  rosterMembers: number;
  /** Of those, the ones with no term covering today, sorted. */
  notServing: readonly string[];
  /**
   * Of notServing, those whose latest term ended on the changeover day (January 3 of this
   * Congress's first year), sorted: members who left with the old Congress, so a file that still
   * names them is the old Congress's.
   */
  endedAtChangeover: readonly string[];
  /** YYYY-MM-DD after which the gate no longer holds; default gateCutoff(congress). */
  cutoff?: string;
}

export type GateDecision =
  /**
   * gated: the Congress's first roster, held to the gate and passing it. cutoffPassed: it would
   * have been held, but the cutoff day has come, so it's written with the members who left at the
   * changeover left out, and the run records a warning.
   */
  | { write: true; gated: boolean; cutoffPassed?: true }
  | { write: false; reason: "empty_roster" | "roster_not_published"; notServing: number; notServingIds: string[] };

/** Days from a to b (YYYY-MM-DD). */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/**
 * Whether today's roster may be written for the current Congress. A Congress's first roster is
 * gated when the sync wrote rosters for an earlier Congress, or the Congress began under
 * NEW_CONGRESS_DAYS ago: either way, the file may still be the last Congress's.
 *
 * The gate holds the roster back only while the file names a member whose latest term ended at
 * the changeover: that's what a stale file looks like (the old Congress's rosters, with the members
 * who left). Members not serving for any other reason (a death, a resignation, a member the
 * records haven't caught up with) don't hold it back; they're left out and counted, as on any
 * night. From the cutoff day on (March 1 of the Congress's first year) the gate stops holding:
 * the roster is written without the members who left, and the decision says so, so the run
 * records a warning for the health check.
 *
 * After the first roster, or for a first load late in a Congress, members not serving are left
 * out of the roster and counted (see the store).
 */
export function decideRoster(input: GateInput): GateDecision {
  if (input.rosterMembers === 0) return { write: false, reason: "empty_roster", notServing: 0, notServingIds: [] };
  const gated = !input.hasOwnSnapshot && (input.hasEarlierSnapshot || daysBetween(changeoverDay(input.congress), input.today) < NEW_CONGRESS_DAYS);
  if (!gated) return { write: true, gated: false };
  if (input.endedAtChangeover.length === 0) return { write: true, gated: true };
  if (input.today >= (input.cutoff ?? gateCutoff(input.congress))) return { write: true, gated: false, cutoffPassed: true };
  return { write: false, reason: "roster_not_published", notServing: input.endedAtChangeover.length, notServingIds: input.endedAtChangeover.slice(0, 20) };
}

/** YYYY-MM-DD of an instant in UTC: the day a nightly run records (the Congress switches on UTC days too). */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

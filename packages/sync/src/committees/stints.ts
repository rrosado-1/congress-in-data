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
 * A new Congress (January 3 of an odd year): the file keeps listing the old Congress's rosters
 * until congress-legislators publishes new ones, weeks in. The last roster written before January 3
 * closes the old Congress's stints (nothing is written for it after that). From January 3, a
 * Congress's first roster is written only once every member the file names holds a term covering
 * that day, which a stale file (with members who've left) fails. See decideRoster.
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
}

export function planStints({ running, roster, today, openDay, previousDay }: PlanInput): StintPlan {
  if (openDay !== null && openDay > today) throw new Error(`a roster was written for ${openDay}, after today (${today}); is the clock wrong?`);
  const rerun = openDay === today;
  const plan: StintPlan = { extend: [], insert: [], revert: [], remove: [], ended: [], changed: [], changedCommittees: new Set(), changedMembers: new Set() };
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

  for (const r of roster) {
    const stint = open.get(key(r));
    if (!stint) {
      plan.insert.push(r);
      mark(r);
      continue;
    }
    open.delete(key(r));
    plan.extend.push({ ...r, firstSeen: stint.firstSeen });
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
}

export type GateDecision =
  | { write: true; gated: boolean }
  | { write: false; reason: "empty_roster" | "roster_not_published"; notServing: number; notServingIds: string[] };

/** Days from a to b (YYYY-MM-DD). */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/**
 * Whether today's roster may be written for the current Congress. A Congress's first roster is
 * gated (every member named must hold a term covering today) when the sync wrote rosters for an
 * earlier Congress, or the Congress began under NEW_CONGRESS_DAYS ago: either way, the file may
 * still be the last Congress's. After the first roster, or for a first load late in a Congress,
 * members not serving are left out of the roster and counted instead (see the store).
 */
export function decideRoster(input: GateInput): GateDecision {
  if (input.rosterMembers === 0) return { write: false, reason: "empty_roster", notServing: 0, notServingIds: [] };
  const start = `${congressStartYear(input.congress)}-01-03`;
  const gated = !input.hasOwnSnapshot && (input.hasEarlierSnapshot || daysBetween(start, input.today) < NEW_CONGRESS_DAYS);
  if (gated && input.notServing.length > 0) {
    return { write: false, reason: "roster_not_published", notServing: input.notServing.length, notServingIds: input.notServing.slice(0, 20) };
  }
  return { write: true, gated };
}

/** YYYY-MM-DD of an instant in UTC: the day a nightly run records (the Congress switches on UTC days too). */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

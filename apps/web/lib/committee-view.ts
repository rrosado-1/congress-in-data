/**
 * Pure helpers for the committee pages: codes and addresses, titles, the roster by side and rank,
 * the party split, leaders, bill counts and the committee's bill list. No data access, so they're
 * easy to test (see lib/committees.ts for the reads).
 *
 * Membership comes from congress-legislators' snapshot of today's rosters, read each night
 * (packages/sync/src/committees). A stint is one member's run on one roster: the first and last
 * day the sync saw it. A stint is running when it was last seen on the Congress's latest snapshot
 * day or later (the stints and the snapshot day are read and cached apart).
 */
import { affiliationLabel, affiliationOn, parseBillId, type Affiliation, type CountGroup, type MemberRecord } from "./bill-view";
import { sortGroups } from "./vote-math";

/** The sync's cache tag for committee reads (packages/sync/src/committees/run.ts COMMITTEES_TAG). */
export const COMMITTEES_TAG = "committees";

// ---------------------------------------------------------------------------
// Codes and addresses.
// ---------------------------------------------------------------------------

export type CommitteeChamber = "house" | "senate" | "joint";

export const COMMITTEE_CHAMBERS: CommitteeChamber[] = ["house", "senate", "joint"];

export const CHAMBER_HEADINGS: Record<CommitteeChamber, string> = { house: "House", senate: "Senate", joint: "Joint" };

export { parseCommitteeCode } from "./committee-code";

/** A full committee's code ends in 00; anything else is a subcommittee. */
export function isFullCommittee(code: string): boolean {
  return code.endsWith("00");
}

// ---------------------------------------------------------------------------
// Titles.
// ---------------------------------------------------------------------------

export type CommitteeTitle = "chair" | "vice_chair" | "co_chair" | "ranking_member" | "ex_officio";

/**
 * The roster's titles, by their letters alone (case, spaces, hyphens and underscores dropped): the
 * stored values (packages/sync/src/committees/parse.ts normalizes them) and the file's own wording.
 */
const TITLES: Record<string, CommitteeTitle> = {
  chair: "chair",
  chairman: "chair",
  chairwoman: "chair",
  chairperson: "chair",
  vicechair: "vice_chair",
  vicechairman: "vice_chair",
  vicechairwoman: "vice_chair",
  cochair: "co_chair",
  cochairman: "co_chair",
  cochairwoman: "co_chair",
  rankingmember: "ranking_member",
  exofficio: "ex_officio",
};

/** A stored or raw title as one of the five the site knows; null for none or one it doesn't know. */
export function normalizeTitle(value: unknown): CommitteeTitle | null {
  if (typeof value !== "string") return null;
  return TITLES[value.toLowerCase().replace(/[^a-z]/g, "")] ?? null;
}

export const TITLE_LABELS: Record<CommitteeTitle, string> = {
  chair: "Chair",
  vice_chair: "Vice Chair",
  co_chair: "Co-Chair",
  ranking_member: "Ranking Member",
  ex_officio: "Ex Officio",
};

export function titleLabel(value: unknown): string | null {
  const t = normalizeTitle(value);
  return t ? TITLE_LABELS[t] : null;
}

/** Within a rank, who's listed first: chair, co-chair, ranking member, vice chair, then the rest. */
const TITLE_ORDER: Record<CommitteeTitle, number> = { chair: 0, co_chair: 1, ranking_member: 2, vice_chair: 3, ex_officio: 5 };

// ---------------------------------------------------------------------------
// The roster.
// ---------------------------------------------------------------------------

export type Side = "majority" | "minority";

/** A committee_members row: one member's stint on one roster. */
export interface StintRow {
  committee_code: string;
  bioguide_id: string;
  side: Side | null;
  rank: number | null;
  title: string | null;
  first_seen: string;
  last_seen: string;
}

/** A member record with their name as listed, as lib/members.ts reads it. */
export type RosterMemberRecord = MemberRecord & { full_name?: string | null };

export interface RosterMember {
  committeeCode: string;
  bioguideId: string;
  name: string;
  /** Last name, then name: the order among members of the same rank. */
  sortName: string;
  side: Side | null;
  rank: number | null;
  title: CommitteeTitle | null;
  firstSeen: string;
  lastSeen: string;
  /** Still on the roster at the latest snapshot. */
  running: boolean;
  /** For a running stint that began after the first snapshot, the day it was first seen; else null. */
  since: string | null;
  /** Party and caucus on the last day seen (independents who caucus with a party count with it). */
  affiliation: Affiliation | null;
  /** "R-AL", "I*-ME", or "party not on record". */
  label: string;
  /** The chamber the member sat in on the last day seen, from their terms (labels joint committees). */
  chamber: "house" | "senate" | null;
}

function termOn(member: MemberRecord | undefined, day: string): { chamber: string } | null {
  const terms = member?.terms ?? [];
  return (
    terms.find((t) => t.start_date <= day && (t.end_date === null || day <= t.end_date)) ??
    [...terms].sort((a, b) => b.start_date.localeCompare(a.start_date)).find((t) => t.start_date <= day) ??
    null
  );
}

/**
 * Each stint with its member's name and party. `asOf` is the Congress's latest snapshot day (a stint
 * last seen then, or later, is running), `firstLoad` its first (nothing is known before it).
 */
export function rosterMembers(
  stints: readonly StintRow[],
  members: ReadonlyMap<string, RosterMemberRecord>,
  asOf: string | null,
  firstLoad: string | null,
): RosterMember[] {
  return stints.map((s) => {
    const m = members.get(s.bioguide_id);
    const affiliation = m ? affiliationOn(m, s.last_seen) : null;
    const chamber = termOn(m, s.last_seen)?.chamber;
    // Last seen on or after the snapshot day the page was given: the two are read separately, so a
    // stints read can be a night newer than the snapshot read, never counted as having left.
    const running = asOf !== null && s.last_seen >= asOf;
    const name = m ? m.full_name?.trim() || `${m.first_name} ${m.last_name}`.trim() : s.bioguide_id;
    return {
      committeeCode: s.committee_code,
      bioguideId: s.bioguide_id,
      name,
      sortName: `${m?.last_name ?? name} ${name}`.toLowerCase(),
      side: s.side === "majority" || s.side === "minority" ? s.side : null,
      rank: typeof s.rank === "number" && s.rank > 0 ? s.rank : null,
      title: normalizeTitle(s.title),
      firstSeen: s.first_seen,
      lastSeen: s.last_seen,
      running,
      since: running && firstLoad !== null && s.first_seen > firstLoad ? s.first_seen : null,
      affiliation,
      label: affiliationLabel(affiliation),
      chamber: chamber === "house" || chamber === "senate" ? chamber : null,
    };
  });
}

/** rosterMembers by committee code. */
export function rostersByCode(
  stints: readonly StintRow[],
  members: ReadonlyMap<string, RosterMemberRecord>,
  asOf: string | null,
  firstLoad: string | null,
): Map<string, RosterMember[]> {
  const out = new Map<string, RosterMember[]>();
  for (const m of rosterMembers(stints, members, asOf, firstLoad)) {
    const list = out.get(m.committeeCode) ?? [];
    list.push(m);
    out.set(m.committeeCode, list);
  }
  return out;
}

/**
 * One side's order: ranked members by rank (a joint committee ranks each chamber's members apart,
 * so two can share a rank; the chair's title comes first), then members the roster gives no rank,
 * then ex officio members, who sit by office and are listed last.
 */
export function compareRoster(a: RosterMember, b: RosterMember): number {
  const exA = a.title === "ex_officio" ? 1 : 0;
  const exB = b.title === "ex_officio" ? 1 : 0;
  if (exA !== exB) return exA - exB;
  const rankA = a.rank ?? Number.MAX_SAFE_INTEGER;
  const rankB = b.rank ?? Number.MAX_SAFE_INTEGER;
  if (rankA !== rankB) return rankA - rankB;
  const titleA = a.title ? TITLE_ORDER[a.title] : 4;
  const titleB = b.title ? TITLE_ORDER[b.title] : 4;
  return titleA - titleB || a.sortName.localeCompare(b.sortName) || a.bioguideId.localeCompare(b.bioguideId);
}

export interface RosterSides {
  majority: RosterMember[];
  minority: RosterMember[];
  /** Running members the roster gives no side (it always has so far). */
  noSide: RosterMember[];
  /** Stints that ended this Congress, most recently seen first. */
  former: RosterMember[];
}

/** One committee's roster: running members by side, in rank order, and the stints that ended. */
export function rosterSides(roster: readonly RosterMember[]): RosterSides {
  const running = roster.filter((m) => m.running);
  return {
    majority: running.filter((m) => m.side === "majority").sort(compareRoster),
    minority: running.filter((m) => m.side === "minority").sort(compareRoster),
    noSide: running.filter((m) => m.side === null).sort(compareRoster),
    former: roster
      .filter((m) => !m.running)
      .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || a.sortName.localeCompare(b.sortName) || b.firstSeen.localeCompare(a.firstSeen)),
  };
}

/**
 * Running members by the party they count with, the way the vote pages count: an independent who
 * caucuses with a party counts with it (independents), one with no caucus is their own group "I",
 * a member with no party on record is "?". Ex officio members aren't counted.
 */
export function partySplit(roster: readonly RosterMember[]): CountGroup[] {
  const by = new Map<string, CountGroup>();
  for (const m of roster) {
    if (!m.running || m.title === "ex_officio") continue;
    const caucus = m.affiliation?.caucus ?? "?";
    const g = by.get(caucus) ?? { caucus, n: 0, independents: 0 };
    g.n += 1;
    if (m.affiliation && m.affiliation.party !== m.affiliation.caucus) g.independents += 1;
    by.set(caucus, g);
  }
  const groups = sortGroups([...by.values()]);
  // "?" sorts after the parties and independents.
  return [...groups.filter((g) => g.caucus !== "?"), ...groups.filter((g) => g.caucus === "?")];
}

export interface Leader {
  member: RosterMember;
  /** What to call the post: Chair, Co-Chair, Ranking Member or Vice Chair. */
  label: string;
}

export interface Leaders {
  chair: Leader | null;
  /** The minority's lead: the ranking member, or the vice chair where the minority's lead is one (Senate Ethics, Intelligence, Indian Affairs). */
  ranking: Leader | null;
}

/**
 * A committee's chair and the minority's lead, from the running roster. The chair is the member
 * titled chair (the majority side's first, where a roster names two), else a co-chair. The second
 * is the ranking member, else the minority side's vice chair. A joint committee's vice chair is on
 * the majority side (the other chamber's lead) and isn't taken as the minority's lead.
 */
export function committeeLeaders(roster: readonly RosterMember[]): Leaders {
  const running = roster.filter((m) => m.running);
  const sideFirst = (preferred: Side) => (a: RosterMember, b: RosterMember) =>
    Number(a.side !== preferred) - Number(b.side !== preferred) || compareRoster(a, b);
  const pick = (title: CommitteeTitle, preferred: Side, side?: Side) =>
    running.filter((m) => m.title === title && (!side || m.side === side)).sort(sideFirst(preferred))[0] ?? null;
  const chair = pick("chair", "majority") ?? pick("co_chair", "majority");
  const ranking = pick("ranking_member", "minority") ?? pick("vice_chair", "minority", "minority");
  return {
    chair: chair ? { member: chair, label: TITLE_LABELS[chair.title!] } : null,
    ranking: ranking ? { member: ranking, label: TITLE_LABELS[ranking.title!] } : null,
  };
}

/** Only the running members of each roster (the /committees list shows no former members). */
export function runningRosters(rosters: ReadonlyMap<string, readonly RosterMember[]>): Map<string, RosterMember[]> {
  const out = new Map<string, RosterMember[]>();
  for (const [code, list] of rosters) {
    const running = list.filter((m) => m.running);
    if (running.length > 0) out.set(code, running);
  }
  return out;
}

// ---------------------------------------------------------------------------
// One member's seats (the member page).
// ---------------------------------------------------------------------------

/** One of a member's stints on a committee or subcommittee. */
export interface Seat {
  code: string;
  /** The committee's name in the Congress, or its code in capitals when it isn't listed. */
  name: string;
  chamber: CommitteeChamber | null;
  /** Whether the code is listed in the Congress (and so has a page to link to). */
  listed: boolean;
  /** For a subcommittee, its committee; null for a full committee. */
  parent: { code: string; name: string; listed: boolean } | null;
  side: Side | null;
  rank: number | null;
  title: CommitteeTitle | null;
  firstSeen: string;
  lastSeen: string;
  running: boolean;
  /** For a running stint that began after the first snapshot, the day it was first seen; else null. */
  since: string | null;
}

/** A committee and the member's subcommittees of it. */
export interface SeatGroup {
  code: string;
  name: string;
  chamber: CommitteeChamber | null;
  listed: boolean;
  /** Their running seat on the committee itself; null when they sit only on subcommittees of it. */
  seat: Seat | null;
  /** Their running seats on its subcommittees. */
  subcommittees: Seat[];
}

export interface MemberSeats {
  /** Committees they sit on now (or whose subcommittees they sit on), House or Senate first, then joint. */
  current: SeatGroup[];
  /** Stints that ended this Congress, most recently seen first. */
  former: Seat[];
}

const CHAMBER_ORDER: Record<CommitteeChamber, number> = { house: 0, senate: 0, joint: 1 };

/** Leaders first (chair, co-chair, ranking member, vice chair), then members, then ex officio seats. */
function seatOrder(title: CommitteeTitle | null | undefined): number {
  if (title === undefined) return 6;
  return title ? TITLE_ORDER[title] : 4;
}

/**
 * A member's stints in one Congress as the member page lists them: running seats by committee, each
 * subcommittee under its committee (the parent comes from the sources, as the code doesn't always
 * say it, and a member can sit on a subcommittee without its committee: hlqj00), then the stints
 * that ended. `asOf` is the Congress's latest snapshot day (a stint last seen then, or later, is
 * running), `firstLoad` its first.
 */
export function memberSeats(
  stints: readonly StintRow[],
  committees: readonly CommitteeCongressRow[],
  asOf: string | null,
  firstLoad: string | null,
): MemberSeats {
  const byCode = new Map(committees.map((c) => [c.code.toLowerCase(), c]));
  const describe = (code: string) => {
    const c = byCode.get(code);
    return { code, name: c?.name ?? code.toUpperCase(), listed: !!c };
  };
  const seats: Seat[] = stints.map((s) => {
    const code = s.committee_code.toLowerCase();
    const c = byCode.get(code);
    const parentCode = c?.parent_code && c.parent_code.toLowerCase() !== code ? c.parent_code.toLowerCase() : null;
    const running = asOf !== null && s.last_seen >= asOf;
    return {
      ...describe(code),
      chamber: c?.chamber ?? null,
      parent: parentCode ? describe(parentCode) : null,
      side: s.side === "majority" || s.side === "minority" ? s.side : null,
      rank: typeof s.rank === "number" && s.rank > 0 ? s.rank : null,
      title: normalizeTitle(s.title),
      firstSeen: s.first_seen,
      lastSeen: s.last_seen,
      running,
      since: running && firstLoad !== null && s.first_seen > firstLoad ? s.first_seen : null,
    };
  });
  const bySeat = (a: Seat, b: Seat) => seatOrder(a.title) - seatOrder(b.title) || a.name.localeCompare(b.name) || a.code.localeCompare(b.code);

  // One running seat a code: the latest begun, should the sync ever have kept two.
  const running = new Map<string, Seat>();
  for (const s of seats) if (s.running && (!running.has(s.code) || s.firstSeen > running.get(s.code)!.firstSeen)) running.set(s.code, s);

  const groups = new Map<string, SeatGroup>();
  const group = (code: string): SeatGroup => {
    let g = groups.get(code);
    if (!g) {
      const c = byCode.get(code);
      g = { ...describe(code), chamber: c?.chamber ?? null, seat: null, subcommittees: [] };
      groups.set(code, g);
    }
    return g;
  };
  for (const s of running.values()) {
    if (s.parent) group(s.parent.code).subcommittees.push(s);
    else group(s.code).seat = s;
  }
  const current = [...groups.values()];
  for (const g of current) g.subcommittees.sort(bySeat);
  current.sort(
    (a, b) =>
      (a.chamber ? CHAMBER_ORDER[a.chamber] : 2) - (b.chamber ? CHAMBER_ORDER[b.chamber] : 2) ||
      seatOrder(a.seat ? a.seat.title : undefined) - seatOrder(b.seat ? b.seat.title : undefined) ||
      a.name.localeCompare(b.name) ||
      a.code.localeCompare(b.code),
  );
  const kept = new Set(running.values());
  const former = seats
    .filter((s) => !kept.has(s))
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || a.name.localeCompare(b.name) || b.firstSeen.localeCompare(a.firstSeen));
  return { current, former };
}

/**
 * A seat in words: "Chair, majority side", "Majority side, rank 3", "Ex officio, minority side". On a
 * joint committee each chamber's members are ranked apart, so the rank says which chamber's. A
 * leader's rank 1 adds nothing to the title and is left out; an ex officio seat's rank is the
 * roster's order, not seniority, and is left out too.
 */
export function seatText(seat: Pick<Seat, "side" | "rank" | "title" | "chamber">, memberChamber: "house" | "senate" | null = null): string {
  const parts: string[] = [];
  if (seat.title === "ex_officio") parts.push("Ex officio");
  else if (seat.title) parts.push(TITLE_LABELS[seat.title]);
  if (seat.side) parts.push(`${parts.length ? seat.side : seat.side === "majority" ? "Majority" : "Minority"} side`);
  if (seat.rank !== null && seat.title !== "ex_officio" && !(seat.title && seat.rank === 1)) {
    const where = seat.chamber === "joint" && memberChamber ? ` among ${memberChamber === "senate" ? "senators" : "House members"}` : "";
    parts.push(`rank ${seat.rank}${where}`);
  }
  return parts.join(", ") || "No side or rank listed";
}

/** A term as the member page has it. */
export interface SeatTerm {
  chamber: string;
  start_date: string;
  end_date: string | null;
}

/** Why a member has no seat on record in a Congress whose rosters are published. */
export type NoSeats =
  /** No term in the Congress. */
  | { kind: "not_in_congress" }
  /** Their time in the Congress ended before the first roster, so their seats aren't known. */
  | { kind: "left_before_records"; chamber: string; ended: string }
  /** They took office during the Congress (a new member is listed once a roster names them). */
  | { kind: "new_member"; chamber: string; started: string }
  /** In the Congress throughout and on no roster: the Speaker, some party leaders. */
  | { kind: "none"; chamber: string };

/**
 * Why a member with no stints in the Congress has none. `firstLoad` is the Congress's first roster
 * snapshot. A term counts for the Congress when it overlaps January 3 to January 3 two years on.
 */
export function noSeatsReason(terms: readonly SeatTerm[], congress: number, firstLoad: string | null): NoSeats {
  const year = 1789 + (congress - 1) * 2;
  const start = `${year}-01-03`;
  const end = `${year + 2}-01-03`;
  const inCongress = terms
    .filter((t) => t.start_date < end && (t.end_date === null || t.end_date > start))
    .sort((a, b) => b.start_date.localeCompare(a.start_date));
  const last = inCongress[0];
  if (!last) return { kind: "not_in_congress" };
  if (firstLoad && last.end_date !== null && last.end_date < end && last.end_date <= firstLoad) {
    return { kind: "left_before_records", chamber: last.chamber, ended: last.end_date };
  }
  // A term that began after the Congress did, with no earlier one in it running into it.
  const began = inCongress.reduce((d, t) => (t.start_date < d ? t.start_date : d), last.start_date);
  if (began > start) return { kind: "new_member", chamber: last.chamber, started: last.start_date };
  return { kind: "none", chamber: last.chamber };
}

// ---------------------------------------------------------------------------
// Bill counts.
// ---------------------------------------------------------------------------

/** A committee_bill_counts row: distinct bills by activity, and how far the referred bills got. */
export interface BillCounts {
  congress: number;
  committee_code: string;
  bills: number;
  referred: number;
  hearings: number;
  markup: number;
  reported: number;
  discharged: number;
  other_activity: number;
  referred_reported: number;
  referred_passed_chamber: number;
  referred_became_law: number;
  latest_activity: string | null;
}

export interface FunnelStep {
  label: string;
  n: number;
  /** Share of the referred bills whose stage is known, 0 to 1; null when none is known. */
  share: number | null;
}

export interface Funnel {
  /** Referred bills whose stage is known: the funnel's base. */
  known: number;
  /** Referred bills with no stage yet (stored before stages were derived, or not yet reached). */
  unknown: number;
  steps: FunnelStep[];
}

/**
 * How far the bills referred to the committee got, by where they are now. A bill with no stage yet
 * counts in none of the view's steps, so it's left out of the base too (rather than counted as
 * stuck in committee) and `unknown` says how many there are.
 */
export function billFunnel(
  c: Pick<BillCounts, "referred" | "referred_reported" | "referred_passed_chamber" | "referred_became_law">,
  unknownStage: number,
): Funnel {
  const unknown = Math.max(0, Math.min(c.referred, unknownStage));
  const known = c.referred - unknown;
  const share = (n: number) => (known > 0 ? n / known : null);
  return {
    known,
    unknown,
    steps: [
      { label: "Reported by a committee or further", n: c.referred_reported, share: share(c.referred_reported) },
      { label: "Passed a chamber", n: c.referred_passed_chamber, share: share(c.referred_passed_chamber) },
      { label: "Became law", n: c.referred_became_law, share: share(c.referred_became_law) },
    ],
  };
}

/** The subcommittees' counts added up, for a full committee's page ("plus 40 bills with hearings in subcommittees"). */
export function sumCounts(rows: readonly BillCounts[]): Pick<BillCounts, "referred" | "hearings" | "markup" | "reported" | "discharged" | "other_activity"> {
  const out = { referred: 0, hearings: 0, markup: 0, reported: 0, discharged: 0, other_activity: 0 };
  for (const r of rows) for (const k of Object.keys(out) as (keyof typeof out)[]) out[k] += r[k] ?? 0;
  return out;
}

// ---------------------------------------------------------------------------
// The bill list and its filter.
// ---------------------------------------------------------------------------

export const ACTIVITY_FILTERS = {
  all: "All activity",
  referred: "Referred",
  hearings: "Hearings",
  markup: "Markup",
  reported: "Reported",
  discharged: "Discharged",
  other: "Other activity",
} as const;

export type ActivityFilter = keyof typeof ACTIVITY_FILTERS;

/** "130 bills marked up": a filter in the bill list's count line. */
export const ACTIVITY_PHRASES: Record<Exclude<ActivityFilter, "all">, string> = {
  referred: "referred",
  hearings: "with hearings",
  markup: "marked up",
  reported: "reported",
  discharged: "discharged",
  other: "with other activity",
};
export type ActivityKind = Exclude<ActivityFilter, "all">;

export function isActivityFilter(value: unknown): value is ActivityFilter {
  return typeof value === "string" && Object.hasOwn(ACTIVITY_FILTERS, value);
}

/**
 * The kind of a stored activity (bill_committees.activity, Congress.gov's wording), matched the way
 * the committee_bill_counts view matches it, so the filter and the counts agree: "Referred to",
 * "Hearings by ..." (full committee or subcommittee), "Markup by", "Reported by" and "Reported
 * original measure", "Discharged from"; anything else (Congress.gov's "Unknown") is other activity.
 */
export function activityKind(activity: string): ActivityKind {
  if (activity === "Referred to") return "referred";
  if (activity.startsWith("Hearings by")) return "hearings";
  if (activity === "Markup by") return "markup";
  if (activity === "Reported by" || activity === "Reported original measure") return "reported";
  if (activity === "Discharged from") return "discharged";
  return "other";
}

/** What an activity is called in the bill list. */
export function activityLabel(activity: string): string {
  if (activity === "Unknown") return "Other activity";
  const a = activity.replace(/\s+/g, " ").trim();
  return a ? a.charAt(0).toUpperCase() + a.slice(1).toLowerCase() : "Other activity";
}

export interface CommitteeActivity {
  bill_id: string;
  activity: string;
  activity_date: string;
}

export interface CommitteeBill {
  billId: string;
  /** The newest of the activities the filter keeps. */
  latest: string;
  /** Those activities, newest first, once each. */
  activities: { activity: string; date: string }[];
}

/** Newer bill numbers first within a day, and a stable order between types. */
function compareBillIds(a: string, b: string): number {
  const x = parseBillId(a);
  const y = parseBillId(b);
  if (!x || !y) return a.localeCompare(b);
  return y.congress - x.congress || y.number - x.number || x.type.localeCompare(y.type);
}

/**
 * A committee's bills, once each, newest activity first: the bills with at least one activity of
 * the filter's kind, dated by the newest such activity.
 */
export function committeeBills(rows: readonly CommitteeActivity[], filter: ActivityFilter): CommitteeBill[] {
  const by = new Map<string, CommitteeBill>();
  for (const r of rows) {
    if (filter !== "all" && activityKind(r.activity) !== filter) continue;
    const b = by.get(r.bill_id) ?? { billId: r.bill_id, latest: r.activity_date, activities: [] };
    if (r.activity_date > b.latest) b.latest = r.activity_date;
    if (!b.activities.some((a) => a.activity === r.activity && a.date === r.activity_date)) b.activities.push({ activity: r.activity, date: r.activity_date });
    by.set(r.bill_id, b);
  }
  const out = [...by.values()];
  for (const b of out) b.activities.sort((x, y) => y.date.localeCompare(x.date) || x.activity.localeCompare(y.activity));
  return out.sort((a, b) => b.latest.localeCompare(a.latest) || compareBillIds(a.billId, b.billId));
}

export const COMMITTEE_BILL_PAGE_SIZE = 50;
/** The highest page an address may ask for. */
const MAX_PAGE = 1000;

export interface CommitteePageState {
  congress: number;
  activity: ActivityFilter;
  page: number;
}

function one(params: Record<string, string | string[] | undefined>, k: string): string | undefined {
  const v = params[k];
  return typeof v === "string" ? v : undefined;
}

/** The committee page's state from its query string; anything unknown, malformed or repeated falls back to the default. */
export function committeePageState(params: Record<string, string | string[] | undefined>, congress: number): CommitteePageState {
  const activity = one(params, "activity");
  const page = one(params, "page") ?? "1";
  return {
    congress,
    activity: isActivityFilter(activity) ? activity : "all",
    page: /^\d{1,4}$/.test(page) ? Math.max(1, Math.min(MAX_PAGE, Number(page))) : 1,
  };
}

/** A committee's page with the given changes, leaving defaults out of the address. Any change but `page` goes back to page 1. */
export function committeeHref(code: string, state: Pick<CommitteePageState, "congress"> & Partial<CommitteePageState>, latest: number, change: Partial<CommitteePageState> = {}): string {
  const next = { activity: "all" as ActivityFilter, page: 1, ...state, ...(Object.keys(change).some((k) => k !== "page") ? { page: 1 } : {}), ...change };
  const q = new URLSearchParams();
  if (next.congress !== latest) q.set("congress", String(next.congress));
  if (next.activity !== "all") q.set("activity", next.activity);
  if (next.page !== 1) q.set("page", String(next.page));
  const s = q.toString();
  return `/committees/${code}${s ? `?${s}` : ""}`;
}

/** /committees for a Congress. */
export function committeesHref(congress: number, latest: number): string {
  return congress === latest ? "/committees" : `/committees?congress=${congress}`;
}

// ---------------------------------------------------------------------------
// The list of committees.
// ---------------------------------------------------------------------------

/** A committee_congresses row: a committee's name, type and parent in one Congress. */
export interface CommitteeCongressRow {
  congress: number;
  code: string;
  chamber: CommitteeChamber;
  name: string;
  type: string | null;
  parent_code: string | null;
}

export interface CommitteeNode<T extends Pick<CommitteeCongressRow, "code" | "name" | "parent_code" | "chamber">> {
  committee: T;
  subcommittees: T[];
}

/**
 * Committees by chamber, each with its subcommittees beneath, by name. The parent comes from the
 * sources (a code doesn't always say it: hlqj00 sits under hsju00). A subcommittee whose parent
 * isn't listed is shown as a committee of its own.
 */
export function committeeTree<T extends Pick<CommitteeCongressRow, "code" | "name" | "parent_code" | "chamber">>(
  rows: readonly T[],
): Record<CommitteeChamber, CommitteeNode<T>[]> {
  const codes = new Set(rows.map((r) => r.code));
  const byName = (a: T, b: T) => a.name.localeCompare(b.name) || a.code.localeCompare(b.code);
  const tops = rows.filter((r) => !r.parent_code || !codes.has(r.parent_code) || r.parent_code === r.code).sort(byName);
  const out: Record<CommitteeChamber, CommitteeNode<T>[]> = { house: [], senate: [], joint: [] };
  for (const t of tops) {
    const node = { committee: t, subcommittees: rows.filter((r) => r.parent_code === t.code && r.code !== t.code).sort(byName) };
    (out[t.chamber] ?? out.joint).push(node);
  }
  return out;
}

/**
 * The committee on Congress.gov. Congress.gov's addresses are /committee/{chamber}-{name}/{code}
 * (house-judiciary/hsju00), a subcommittee under its committee's name; the name part is made from
 * the committee's name here, without "Committee" and anything in parentheses.
 */
export function congressGovCommitteeUrl(chamber: CommitteeChamber, code: string, committeeName: string): string {
  const words = committeeName
    .replace(/\([^)]*\)/g, " ")
    .replace(/\bcommittee\b/gi, " ")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `https://www.congress.gov/committee/${chamber}-${words || "committee"}/${code}`;
}

/** A share as a whole percentage ("12%", "<1%"), or a dash for none. */
export function percentText(share: number | null): string {
  if (share === null) return "–";
  const p = share * 100;
  if (p > 0 && p < 1) return "<1%";
  return `${Math.round(p)}%`;
}

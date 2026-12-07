/**
 * Pure helpers for the members list and the member page's statistics: the nomination switch,
 * unity scores (combined and by caucus), missed-vote rates and their coverage notes, the list's
 * filters, sorting and URLs. No data access, so they're easy to test (lib/members.ts reads).
 *
 * The figures come from the party statistics views (supabase/migrations/20261209000000_party_stats.sql):
 * member_unity (one row per member, chamber, Congress, caucus and nomination flag) and
 * member_missed_votes (one row per member, chamber and Congress, with `coverage`).
 */
import { memberInitials, memberPhotoUrl } from "./member-photo";
import { affiliationOn, type Affiliation, type MemberRecord, type PeriodRow } from "./bill-view";
import { COUNT_NOMINATIONS_BY_DEFAULT, groupName } from "./vote-math";
import { STATE_NAMES } from "./states";

export type Chamber = "house" | "senate";

// ---------------------------------------------------------------------------
// The nomination switch.
// ---------------------------------------------------------------------------

/**
 * Whether nomination votes count in unity scores and votes against the party: `?nominations=on` or
 * `?nominations=off` (the same values as /parties), else COUNT_NOMINATIONS_BY_DEFAULT (off). Missed
 * votes always count every roll call, nominations included.
 */
export function pickNominations(value: unknown): boolean {
  if (value === "on") return true;
  if (value === "off") return false;
  return COUNT_NOMINATIONS_BY_DEFAULT;
}

/** The query value for a nomination choice; null when it's the default (left out of the address). */
export function nominationsParam(include: boolean): string | null {
  return include === COUNT_NOMINATIONS_BY_DEFAULT ? null : include ? "on" : "off";
}

// ---------------------------------------------------------------------------
// Unity.
// ---------------------------------------------------------------------------

/** A member_unity row. */
export interface UnityRow {
  congress: number;
  chamber: Chamber;
  bioguide_id: string;
  caucus: string;
  nomination: boolean;
  unity_votes: number;
  with_party: number;
  against_party: number;
  present: number;
  not_voting: number;
  independent: boolean;
  last_voted_at: string | null;
}

export interface UnityPart {
  caucus: string;
  /** Party unity votes held while counted with this caucus. */
  unityVotes: number;
  withParty: number;
  againstParty: number;
  present: number;
  notVoting: number;
  /**
   * Independent on at least one of these votes, counted with this caucus (member_unity.independent
   * is true for a whole row if they were independent on any vote in it, so not "independent throughout").
   */
  independent: boolean;
  /** withParty / (withParty + againstParty); null when they cast no yea or nay on those votes. */
  score: number | null;
}

export interface Unity extends Omit<UnityPart, "caucus"> {
  /** One part per caucus they were counted with, most party unity votes first. Two or more if they changed caucus. */
  byCaucus: UnityPart[];
}

function score(withParty: number, againstParty: number): number | null {
  const n = withParty + againstParty;
  return n > 0 ? withParty / n : null;
}

/**
 * A member's unity in one chamber and Congress from their member_unity rows (pass only that
 * chamber's and Congress's rows): nomination rows count only when `includeNominations`. Null when
 * no row is left: no party unity votes as a member of either party (or an independent with no
 * caucus, who has no party side).
 */
export function combineUnity(rows: readonly UnityRow[], includeNominations: boolean): Unity | null {
  const kept = rows.filter((r) => includeNominations || !r.nomination);
  if (kept.length === 0) return null;
  const by = new Map<string, UnityPart>();
  for (const r of kept) {
    const p = by.get(r.caucus) ?? { caucus: r.caucus, unityVotes: 0, withParty: 0, againstParty: 0, present: 0, notVoting: 0, independent: false, score: null };
    p.unityVotes += r.unity_votes;
    p.withParty += r.with_party;
    p.againstParty += r.against_party;
    p.present += r.present;
    p.notVoting += r.not_voting;
    p.independent ||= r.independent;
    by.set(r.caucus, p);
  }
  const byCaucus = [...by.values()]
    .map((p) => ({ ...p, score: score(p.withParty, p.againstParty) }))
    .sort((a, b) => b.unityVotes - a.unityVotes || a.caucus.localeCompare(b.caucus));
  const sum = (k: "unityVotes" | "withParty" | "againstParty" | "present" | "notVoting") => byCaucus.reduce((n, p) => n + p[k], 0);
  return {
    unityVotes: sum("unityVotes"),
    withParty: sum("withParty"),
    againstParty: sum("againstParty"),
    present: sum("present"),
    notVoting: sum("notVoting"),
    independent: byCaucus.some((p) => p.independent),
    score: score(sum("withParty"), sum("againstParty")),
    byCaucus,
  };
}

// ---------------------------------------------------------------------------
// Missed votes.
// ---------------------------------------------------------------------------

export type Coverage = "every_roll_call" | "some_roll_calls" | "only_when_voting";

/** A member_missed_votes row. */
export interface MissedRow {
  congress: number;
  chamber: Chamber;
  bioguide_id: string;
  roll_calls: number;
  yea: number;
  nay: number;
  present: number;
  not_voting: number;
  nomination_roll_calls: number;
  nomination_not_voting: number;
  first_voted_at: string | null;
  last_voted_at: string | null;
  independent: boolean;
  span_roll_calls: number;
  unlisted_roll_calls: number;
  coverage: Coverage;
}

export type Missed =
  | {
      /** A rate to show. `partial` for delegates and the Resident Commissioner: over the roll calls they may vote in. */
      kind: "rate";
      missed: number;
      rollCalls: number;
      rate: number;
      partial: boolean;
    }
  /** The Speaker: the record lists them only when they vote, so no rate can be worked out. */
  | { kind: "only_when_voting"; voted: number }
  /** No roll calls on record. */
  | { kind: "none" };

export function missedVotes(row: MissedRow | null | undefined): Missed {
  if (!row || row.roll_calls <= 0) return { kind: "none" };
  if (row.coverage === "only_when_voting") return { kind: "only_when_voting", voted: row.roll_calls - row.not_voting };
  return { kind: "rate", missed: row.not_voting, rollCalls: row.roll_calls, rate: row.not_voting / row.roll_calls, partial: row.coverage === "some_roll_calls" };
}

/** The plain-language note that goes with a missed-vote figure, or null when none is needed. */
export function missedNote(m: Missed, chamber: Chamber): string | null {
  if (m.kind === "only_when_voting") {
    return "The House record lists the Speaker only on roll calls the Speaker votes in, so it doesn't show when the Speaker didn't vote. No missed-vote rate is shown.";
  }
  if (m.kind === "rate" && m.partial) {
    return chamber === "house"
      ? "The House record doesn't list this member on every roll call while they served (delegates and the Resident Commissioner may vote only on some), so this rate counts only the roll calls that list them."
      : "The Senate record doesn't list this member on every roll call while they served, so this rate counts only the roll calls that list them.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Numbers in words.
// ---------------------------------------------------------------------------

/** "93.4%", "100%", "0%"; "<0.1%" for a rate above zero that rounds to it. */
export function percent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "–";
  if (rate <= 0) return "0%";
  if (rate >= 1) return "100%";
  const p = Math.round(rate * 1000) / 10;
  if (p === 0) return "<0.1%";
  if (p === 100) return ">99.9%";
  return `${p.toFixed(1)}%`;
}

/** "1 vote", "12 votes". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

// ---------------------------------------------------------------------------
// The member page's heading.
// ---------------------------------------------------------------------------

type HeadlineTerm = { chamber: string; state: string; district: number | null; party: string; caucus: string | null; start_date: string; end_date: string | null };

/**
 * What the member page's heading and its description say: the latest term's seat, and the party
 * on the day that term is read for (today, or its last day once it has ended). The party comes from
 * congress-legislators' dated party periods when one covers that day, as the bill and vote pages'
 * affiliations do, so a switch mid-term shows; else from the term.
 */
export function memberHeadline(
  member: { terms: readonly HeadlineTerm[]; party_periods?: readonly PeriodRow[] | null },
  today: string,
): { party: string; caucus: string | null; role: "Senator" | "Representative"; place: string; endedOn: string | null } | null {
  const term = [...member.terms].sort((a, b) => b.start_date.localeCompare(a.start_date))[0];
  if (!term) return null;
  const endedOn = term.end_date && term.end_date < today ? term.end_date : null;
  const day = endedOn ?? today;
  const period = [...(member.party_periods ?? [])]
    .sort((a, b) => b.start_date.localeCompare(a.start_date))
    .find((p) => p.start_date <= day && (p.end_date === null || day <= p.end_date));
  return {
    party: period?.party ?? term.party,
    caucus: period ? period.caucus : term.caucus,
    role: term.chamber === "senate" ? "Senator" : "Representative",
    place:
      `${STATE_NAMES[term.state] ?? term.state}` +
      (term.chamber === "house" && term.district !== null ? (term.district === 0 ? ", at large" : `, district ${term.district}`) : ""),
    endedOn,
  };
}

/** "Democrats", "Democrats*" (with independents counted in), for a caucus part. */
export function caucusLabel(caucus: string, independent: boolean): string {
  return `${groupName(caucus)}${independent && caucus !== "I" ? "*" : ""}`;
}

// ---------------------------------------------------------------------------
// The members of a Congress.
// ---------------------------------------------------------------------------

/** The first and last day of a Congress: January 3 of its first year to January 3 two years on (exclusive). */
export function congressSpan(congress: number): { start: string; end: string } {
  const year = 1789 + (congress - 1) * 2;
  return { start: `${year}-01-03`, end: `${year + 2}-01-03` };
}

/** A term as the members list reads it. */
export interface MemberTerm {
  chamber: Chamber;
  state: string;
  district: number | null;
  party: string;
  caucus: string | null;
  start_date: string;
  end_date: string | null;
}

/** A member with their terms and party periods. */
export interface MemberWithTerms extends MemberRecord {
  full_name: string;
  terms: MemberTerm[];
}

/** Did this term overlap the Congress? A term ending on January 3 belongs to the Congress before. */
export function termInCongress(t: Pick<MemberTerm, "start_date" | "end_date">, congress: number): boolean {
  const { start, end } = congressSpan(congress);
  return t.start_date < end && (t.end_date === null || t.end_date > start);
}

export interface MemberListRow {
  bioguide_id: string;
  chamber: Chamber;
  name: string;
  /** What a name search looks in: full, first and last name, folded (foldName). */
  searchText: string;
  /** For sorting: last name, then first. */
  sortName: string;
  /** Congress.gov's photo link, or null; initials stand in without one. */
  photo: string | null;
  initials: string;
  state: string;
  district: number | null;
  /** Party and caucus as of the member's last day in this Congress so far; null if not on record. */
  affiliation: Affiliation | null;
  /** The group the member is counted with: D, R, I (an independent with no caucus), or "?" when unknown. */
  group: string;
  unity: Unity | null;
  missed: Missed;
  /** Counted with more than one caucus during this Congress. */
  changedCaucus: boolean;
  /** The day the member took this seat, when that was after the Congress began (a special election, an appointment). */
  joined: string | null;
  /** The day the member's service in this chamber ended, when that was before today and before the Congress ended. */
  left: string | null;
}

/** A name without accents or case, for search. */
export function foldName(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Whether a member's statistics for a Congress belong on the site: some term of theirs on record
 * overlaps the Congress (in either chamber), or nothing on record covers them yet (no member row,
 * a stub, members.is_stub, or no terms at all), since congress-legislators can lag behind the roll
 * calls. False for a member whose terms on record all lie outside the Congress, such as a former
 * member a roll call still lists after they left (the House listed one who resigned in November
 * 2024 as Not Voting on the 119th Congress's opening quorum call).
 */
export function statsBelongTo(
  member: { is_stub?: boolean | null; terms?: readonly Pick<MemberTerm, "start_date" | "end_date">[] | null } | null | undefined,
  congress: number,
): boolean {
  if (!member || member.is_stub || !member.terms || member.terms.length === 0) return true;
  return member.terms.some((t) => termInCongress(t, congress));
}

/** The day a member's party is read on for a Congress: today, or the Congress's last day once it's over. */
export function affiliationDay(congress: number, today: string): string {
  const { end } = congressSpan(congress);
  return today < end ? today : addDay(end, -1);
}

/**
 * One row per member and chamber who served in the Congress: everyone with a term in that
 * chamber overlapping it, plus anyone the statistics list without such a term whose statistics
 * belong to the Congress (statsBelongTo): a member with a term in the other chamber, or one the
 * records haven't caught up with yet. A former member whose terms all ended before the Congress
 * is left out even if a roll call lists them.
 */
export function buildMemberRows(input: {
  congress: number;
  members: readonly MemberWithTerms[];
  unity: readonly UnityRow[];
  missed: readonly MissedRow[];
  includeNominations: boolean;
  today: string;
}): MemberListRow[] {
  const { congress } = input;
  const asOf = affiliationDay(congress, input.today);
  const key = (id: string, chamber: string) => `${id}|${chamber}`;
  const members = new Map(input.members.map((m) => [m.bioguide_id, m]));
  const keys = new Set<string>();
  for (const m of input.members) for (const t of m.terms) if (termInCongress(t, congress)) keys.add(key(m.bioguide_id, t.chamber));
  const unity = new Map<string, UnityRow[]>();
  const belongs = (id: string) => statsBelongTo(members.get(id), congress);
  for (const u of input.unity) {
    if (u.congress !== congress || !belongs(u.bioguide_id)) continue;
    unity.set(key(u.bioguide_id, u.chamber), [...(unity.get(key(u.bioguide_id, u.chamber)) ?? []), u]);
    keys.add(key(u.bioguide_id, u.chamber));
  }
  const missed = new Map<string, MissedRow>();
  for (const m of input.missed) {
    if (m.congress !== congress || !belongs(m.bioguide_id)) continue;
    missed.set(key(m.bioguide_id, m.chamber), m);
    keys.add(key(m.bioguide_id, m.chamber));
  }

  const rows: MemberListRow[] = [];
  for (const k of keys) {
    const [id, chamber] = k.split("|") as [string, Chamber];
    const member = members.get(id);
    const inChamber = (member?.terms ?? []).filter((t) => t.chamber === chamber).sort((a, b) => b.start_date.localeCompare(a.start_date));
    const term = inChamber.find((t) => termInCongress(t, congress)) ?? inChamber[0];
    const affiliation = member ? affiliationOn(member, asOf) : null;
    const u = unity.get(k) ?? [];
    const span = congressSpan(congress);
    const here = inChamber.filter((t) => termInCongress(t, congress));
    const firstStart = here.length > 0 ? here[here.length - 1]?.start_date ?? null : null;
    const lastEnd = here.length > 0 ? here[0]?.end_date ?? null : null;
    const first = member?.first_name ?? "";
    const last = member?.last_name ?? id;
    const name = member?.full_name || `${first} ${last}`.trim();
    rows.push({
      bioguide_id: id,
      chamber,
      name,
      searchText: foldName(`${name} ${first} ${last}`),
      sortName: foldName(`${last} ${first}`),
      photo: memberPhotoUrl(member?.depiction_url),
      initials: memberInitials(first, member ? member.last_name : ""),
      state: term?.state ?? affiliation?.state ?? "",
      district: term?.district ?? null,
      affiliation,
      group: affiliation?.caucus ?? "?",
      unity: combineUnity(u, input.includeNominations),
      missed: missedVotes(missed.get(k)),
      changedCaucus: new Set(u.map((r) => r.caucus)).size > 1,
      // A week's grace: the House is sworn in on January 3 but some members a few days later.
      joined: firstStart && firstStart > addDay(span.start, 7) ? firstStart : null,
      left: lastEnd && lastEnd < input.today && lastEnd < span.end ? lastEnd : null,
    });
  }
  return rows;
}

function addDay(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// The list's filters, sorting and URLs.
// ---------------------------------------------------------------------------

export type ChamberFilter = "all" | Chamber;
export type PartyFilter = "all" | "D" | "R" | "I";
export type MemberSort = "name" | "unity_asc" | "unity_desc" | "missed_desc" | "missed_asc";

export const MEMBER_SORTS: Record<MemberSort, string> = {
  name: "Name",
  unity_asc: "Party unity, lowest first",
  unity_desc: "Party unity, highest first",
  missed_desc: "Missed votes, most first",
  missed_asc: "Missed votes, fewest first",
};

export interface MemberListState {
  congress: number;
  chamber: ChamberFilter;
  party: PartyFilter;
  /** A two-letter state or territory code, or "" for any. */
  state: string;
  q: string;
  sort: MemberSort;
  nominations: boolean;
}

/** The longest name search accepted. */
export const MAX_NAME_SEARCH = 60;

function one(params: Record<string, string | string[] | undefined>, k: string): string | undefined {
  const v = params[k];
  return typeof v === "string" ? v : undefined;
}

/** The list's state from its query string; anything unknown or malformed falls back to the default. */
export function memberListState(params: Record<string, string | string[] | undefined>, congress: number): MemberListState {
  const chamber = one(params, "chamber");
  const party = one(params, "party")?.toUpperCase();
  const state = one(params, "state")?.toUpperCase() ?? "";
  const sort = one(params, "sort") ?? "";
  const q = (one(params, "q") ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  return {
    congress,
    chamber: chamber === "house" || chamber === "senate" ? chamber : "all",
    party: party === "D" || party === "R" || party === "I" ? party : "all",
    state: Object.hasOwn(STATE_NAMES, state) ? state : "",
    q: q.length <= MAX_NAME_SEARCH ? q : "",
    sort: Object.hasOwn(MEMBER_SORTS, sort) ? (sort as MemberSort) : "name",
    nominations: pickNominations(one(params, "nominations")),
  };
}

/** /members with the given changes, leaving defaults out of the address. */
export function membersHref(state: MemberListState, change: Partial<MemberListState>, latest: number): string {
  const next = { ...state, ...change };
  const q = new URLSearchParams();
  if (next.congress !== latest) q.set("congress", String(next.congress));
  if (next.chamber !== "all") q.set("chamber", next.chamber);
  if (next.party !== "all") q.set("party", next.party);
  if (next.state) q.set("state", next.state);
  if (next.q) q.set("q", next.q);
  if (next.sort !== "name") q.set("sort", next.sort);
  const n = nominationsParam(next.nominations);
  if (n) q.set("nominations", n);
  const s = q.toString();
  return s ? `/members?${s}` : "/members";
}

export function isUnfilteredMembers(s: MemberListState): boolean {
  return s.chamber === "all" && s.party === "all" && !s.state && !s.q;
}

/**
 * The rows the filters keep. The name search looks in the full, first and last names together
 * (so "Chuck Schumer" finds Charles E. Schumer, whose first name on record is Chuck), ignoring
 * accents and case; every word searched for must appear in one of them.
 */
export function filterMembers(rows: readonly MemberListRow[], s: Pick<MemberListState, "chamber" | "party" | "state" | "q">): MemberListRow[] {
  const words = foldName(s.q).split(" ").filter(Boolean);
  return rows.filter((r) => {
    if (s.chamber !== "all" && r.chamber !== s.chamber) return false;
    if (s.party !== "all" && r.group !== s.party) return false;
    if (s.state && r.state !== s.state) return false;
    if (words.length) {
      if (!words.every((w) => r.searchText.includes(w))) return false;
    }
    return true;
  });
}

/** The figure a sort orders by; null sorts last whichever way. */
function sortValue(r: MemberListRow, sort: MemberSort): number | null {
  if (sort === "unity_asc" || sort === "unity_desc") return r.unity?.score ?? null;
  if (sort === "missed_asc" || sort === "missed_desc") return r.missed.kind === "rate" ? r.missed.rate : null;
  return null;
}

/** Rows in the chosen order; members without the figure come last, and ties go by name. */
export function sortMembers(rows: readonly MemberListRow[], sort: MemberSort): MemberListRow[] {
  const byName = (a: MemberListRow, b: MemberListRow) =>
    a.sortName.localeCompare(b.sortName) || a.chamber.localeCompare(b.chamber) || a.bioguide_id.localeCompare(b.bioguide_id);
  if (sort === "name") return [...rows].sort(byName);
  const dir = sort.endsWith("_asc") ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = sortValue(a, sort);
    const y = sortValue(b, sort);
    if (x === null || y === null) return x === y ? byName(a, b) : x === null ? 1 : -1;
    return (x - y) * dir || byName(a, b);
  });
}

/** "CA-12", "VT at large", "MD" for a senator. */
export function seatText(chamber: Chamber, state: string, district: number | null): string {
  if (chamber === "senate" || district === null) return state;
  return district === 0 ? `${state} at large` : `${state}-${district}`;
}

// ---------------------------------------------------------------------------
// The member page.
// ---------------------------------------------------------------------------

export interface StatBlock {
  congress: number;
  chamber: Chamber;
  unity: Unity | null;
  missed: Missed;
  /** Whether the member has nomination votes among their party unity votes (the switch matters). */
  hasNominations: boolean;
}

/**
 * A member's statistics, one block per Congress and chamber they have figures for, newest Congress
 * first (the House before the Senate within one). Congresses the member's record doesn't cover
 * (statsBelongTo) are left out, as on the list.
 */
export function memberStatBlocks(
  unity: readonly UnityRow[],
  missed: readonly MissedRow[],
  includeNominations: boolean,
  member: Parameters<typeof statsBelongTo>[0],
): StatBlock[] {
  const key = (c: number, ch: string) => `${c}|${ch}`;
  const keys = new Map<string, { congress: number; chamber: Chamber }>();
  for (const r of [...unity, ...missed]) if (statsBelongTo(member, r.congress)) keys.set(key(r.congress, r.chamber), { congress: r.congress, chamber: r.chamber });
  return [...keys.values()]
    .sort((a, b) => b.congress - a.congress || a.chamber.localeCompare(b.chamber))
    .map(({ congress, chamber }) => {
      const u = unity.filter((r) => r.congress === congress && r.chamber === chamber);
      return {
        congress,
        chamber,
        unity: combineUnity(u, includeNominations),
        missed: missedVotes(missed.find((r) => r.congress === congress && r.chamber === chamber)),
        hasNominations: u.some((r) => r.nomination),
      };
    });
}

/**
 * The member page's address with the nomination choice and, for the committees section, a Congress
 * other than the current one (null leaves it out).
 */
export function memberHref(bioguide: string, includeNominations: boolean, congress: number | null = null): string {
  const q = new URLSearchParams();
  const n = nominationsParam(includeNominations);
  if (n) q.set("nominations", n);
  if (congress !== null) q.set("congress", String(congress));
  const s = q.toString();
  return `/members/${bioguide}${s ? `?${s}` : ""}`;
}

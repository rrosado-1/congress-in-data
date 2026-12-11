/**
 * Pure helpers for the bill pages: types and labels, stages, the stage tracker, the action
 * timeline, sponsors' party on a date, cosponsor counts, search and list URLs. No data access, so
 * they're easy to test (see lib/bills.ts for the reads).
 */
import { groupName, memberLabel, sortGroups } from "./vote-math";

// ---------------------------------------------------------------------------
// Bill types.
// ---------------------------------------------------------------------------

export type BillType = "hr" | "s" | "hjres" | "sjres" | "hconres" | "sconres" | "hres" | "sres";

/**
 * The eight types, in the order the list's filter shows them. `path` is Congress.gov's URL segment
 * (https://www.congress.gov/bill/119th-congress/senate-bill/5).
 */
export const BILL_TYPES: Record<BillType, { label: string; name: string; chamber: "house" | "senate"; path: string }> = {
  hr: { label: "H.R.", name: "House bills", chamber: "house", path: "house-bill" },
  s: { label: "S.", name: "Senate bills", chamber: "senate", path: "senate-bill" },
  hjres: { label: "H.J.Res.", name: "House joint resolutions", chamber: "house", path: "house-joint-resolution" },
  sjres: { label: "S.J.Res.", name: "Senate joint resolutions", chamber: "senate", path: "senate-joint-resolution" },
  hconres: { label: "H.Con.Res.", name: "House concurrent resolutions", chamber: "house", path: "house-concurrent-resolution" },
  sconres: { label: "S.Con.Res.", name: "Senate concurrent resolutions", chamber: "senate", path: "senate-concurrent-resolution" },
  hres: { label: "H.Res.", name: "House resolutions", chamber: "house", path: "house-resolution" },
  sres: { label: "S.Res.", name: "Senate resolutions", chamber: "senate", path: "senate-resolution" },
};

export const BILL_TYPE_KEYS = Object.keys(BILL_TYPES) as BillType[];

export function isBillType(value: unknown): value is BillType {
  return typeof value === "string" && Object.hasOwn(BILL_TYPES, value);
}

/** "119-hr-30", the stored bill ID. */
export function billId(congress: number, type: BillType, number: number): string {
  return `${congress}-${type}-${number}`;
}

/** { congress: 119, type: "hr", number: 30 } from "119-hr-30"; null for anything else. */
export function parseBillId(id: string | null | undefined): { congress: number; type: BillType; number: number } | null {
  const m = /^(\d{1,3})-([a-z]+)-(\d{1,5})$/.exec(id ?? "");
  if (!m || !isBillType(m[2])) return null;
  return { congress: Number(m[1]), type: m[2], number: Number(m[3]) };
}

/** The site's page for a bill: /bills/119/hr/30. */
export function billPath(id: string): string | null {
  const b = parseBillId(id);
  return b ? `/bills/${b.congress}/${b.type}/${b.number}` : null;
}

/**
 * A bill page's address, checked: the Congress, a known type and a number, as the route gives them.
 * `canonical` is false when the address only differs in case or leading zeros (/bills/119/HR/030),
 * so the page can redirect to the one address that's cached.
 */
export function parseBillRoute(congress: string, type: string, number: string): { id: string; congress: number; type: BillType; number: number; canonical: boolean } | null {
  if (!/^\d{1,3}$/.test(congress) || !/^\d{1,5}$/.test(number)) return null;
  const t = type.toLowerCase().replace(/\./g, "");
  if (!isBillType(t)) return null;
  const c = Number(congress);
  const n = Number(number);
  if (c < 1 || n < 1) return null;
  return { id: billId(c, t, n), congress: c, type: t, number: n, canonical: congress === String(c) && type === t && number === String(n) };
}

function ordinalSuffix(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0]!);
}

/** Congress.gov's page for a bill, from its Congress, type and number. */
export function congressGovBillUrl(congress: number, type: BillType, number: number): string {
  return `https://www.congress.gov/bill/${ordinalSuffix(congress)}-congress/${BILL_TYPES[type].path}/${number}`;
}

// ---------------------------------------------------------------------------
// Stages.
// ---------------------------------------------------------------------------

/**
 * The stored stages (bills.status_stage) and their labels. Keep in step with BILL_STAGES in
 * packages/sync/src/bills/status.ts; test/bill-view.test.ts checks the keys match.
 */
export const BILL_STAGES = {
  introduced: "Introduced",
  referred: "Referred to committee",
  reported: "Reported by committee",
  passed_one_chamber: "Passed one chamber",
  passed_both: "Passed both chambers",
  presented: "Presented to President",
  became_law: "Became law",
  vetoed: "Vetoed",
  veto_overridden: "Veto overridden",
  failed: "Failed passage",
  agreed_to: "Agreed to",
  sent_to_states: "Sent to the states",
} as const;

export type BillStage = keyof typeof BILL_STAGES;

export const BILL_STAGE_KEYS = Object.keys(BILL_STAGES) as BillStage[];

export function isBillStage(value: unknown): value is BillStage {
  return typeof value === "string" && Object.hasOwn(BILL_STAGES, value);
}

/** The stage's label, or a plain note for a bill whose status hasn't been derived yet. */
export function stageLabel(stage: string | null | undefined): string {
  return isBillStage(stage) ? BILL_STAGES[stage] : "Stage not worked out yet";
}

/**
 * The stage in words, naming the chamber where bills.status_detail says which one a bill passed
 * ("PASS_OVER:HOUSE" is "Passed the House"); otherwise the stage's label.
 */
export function stageText(stage: string | null | undefined, detail?: string | null): string {
  const m = /^PASS_OVER:(HOUSE|SENATE)$/.exec(detail ?? "");
  if (stage === "passed_one_chamber" && m) return `Passed the ${m[1] === "HOUSE" ? "House" : "Senate"}`;
  return stageLabel(stage);
}

const CONST_AMENDMENT_TITLE = /^Proposing an amendment to the Constitution of the United States/i;

/** "unknown": a step after Introduced on a bill whose stage isn't derived yet. */
export type StepState = "done" | "current" | "todo" | "unknown";

export interface TrackStep {
  stage: BillStage;
  label: string;
  state: StepState;
}

/**
 * The stage tracker: the usual path for the bill's type, with the stage it's at marked current.
 * Committee steps appear only while the bill is at one (plenty of bills skip committee, so they
 * aren't shown as passed). An ending off the usual path (failed, vetoed) replaces the steps after
 * the point it's known to have reached. `detail` is bills.status_detail (bill_info's code), which
 * says whether a law came from a veto override.
 *
 * A failed bill's steps before the failure come from `passage`, the chambers its actions show it
 * passed (passageFromActions), where the caller has read them. status_detail alone can't tell:
 * a second chamber's failure under suspension is PROV_KILL:SUSPENSIONFAILED, the same as a first
 * chamber's, and a later step (a failed cloture vote) can overwrite FAIL:SECOND:* while the stage
 * stays failed. Without `passage` (the list), only what the detail proves is shown: a
 * FAIL:SECOND:* bill passed the other chamber; otherwise the tracker shows the failure alone.
 */
export function stageTrack(
  type: BillType,
  stage: string | null | undefined,
  title?: string | null,
  detail?: string | null,
  passage?: Passage | null,
): TrackStep[] {
  const constAmendment = (type === "hjres" || type === "sjres") && (stage === "sent_to_states" || CONST_AMENDMENT_TITLE.test(title?.trim() ?? ""));
  const path: BillStage[] =
    type === "hres" || type === "sres"
      ? ["introduced", "agreed_to"]
      : type === "hconres" || type === "sconres"
        ? ["introduced", "passed_one_chamber", "agreed_to"]
        : constAmendment
          ? ["introduced", "passed_one_chamber", "passed_both", "sent_to_states"]
          : ["introduced", "passed_one_chamber", "passed_both", "presented", "became_law"];
  const steps = (stages: BillStage[], current: number): TrackStep[] =>
    stages.map((s, i) => ({ stage: s, label: BILL_STAGES[s], state: i < current ? "done" : i === current ? "current" : "todo" }));

  // Not derived yet: every stored bill was introduced; where it went from there isn't known.
  if (!isBillStage(stage)) return steps(path, 1).map((s, i) => (i === 0 ? s : { ...s, state: "unknown" }));
  if (stage === "referred" || stage === "reported") return steps([path[0]!, stage, ...path.slice(1)], 1);
  if (stage === "failed") return failedTrack(detail, passage);
  if (stage === "vetoed") return steps(["introduced", "passed_one_chamber", "passed_both", "presented", "vetoed"], 4);
  if (stage === "veto_overridden") return steps(["introduced", "passed_one_chamber", "passed_both", "presented", "vetoed", "veto_overridden", "became_law"], 5);
  if (stage === "became_law" && detail === "ENACTED:VETO_OVERRIDE") {
    return steps(["introduced", "passed_one_chamber", "passed_both", "presented", "vetoed", "veto_overridden", "became_law"], 6);
  }
  const at = path.indexOf(stage);
  if (at >= 0) return steps(path, at);
  // A stage that doesn't belong to the type's path (a stored value the tracker doesn't expect):
  // show it on its own rather than guess where it sits.
  return steps(["introduced", stage], 1);
}

function failedTrack(detail: string | null | undefined, passage: Passage | null | undefined): TrackStep[] {
  const step = (stage: BillStage, state: StepState, label: string = BILL_STAGES[stage]): TrackStep => ({ stage, label, state });
  // FAIL:SECOND:HOUSE: the House, voting second, failed it, so the Senate had passed it.
  const second = /^FAIL:SECOND:(HOUSE|SENATE)$/.exec(detail ?? "")?.[1];
  const house = !!passage?.house || second === "SENATE";
  const senate = !!passage?.senate || second === "HOUSE";
  if (!passage && !second) return [step("failed", "current")];
  const out = [step("introduced", "done")];
  if (house && senate) out.push(step("passed_one_chamber", "done"), step("passed_both", "done"));
  else if (house || senate) out.push(step("passed_one_chamber", "done", `Passed the ${house ? "House" : "Senate"}`));
  out.push(step("failed", "current"));
  return out;
}

/** The chambers a bill is known to have passed. */
export interface Passage {
  house: boolean;
  senate: boolean;
}

// What a chamber's own record says when it passes or agrees to a measure (the sync's status reads
// the same wordings; see SENATE_MOTIONS and the House floor patterns in packages/sync/src/bills/status.ts).
const SENATE_PASSED =
  /^(?:Passed Senate|(?:Concurrent )?Resolution agreed to in Senate|Senate (?:agreed to|concurred in) (?:the )?(?:conference report|House amendment)|Senate receded from its amendment and concurred|(?:Introduced|Received|Submitted) in the Senate, (?:read twice, |considered, |read the third time, )+and (?:passed|agreed to))/i;
const HOUSE_PASSED_PLAIN = /^(?:Passed House|House agreed to Senate amendment|Pursuant to .* is considered passed House)/i;
// "On passage Passed by ...", "On motion to suspend the rules and pass the bill, as amended Agreed
// to by voice vote." The result has to follow the motion in the same sentence, so "... Failed by
// the Yeas and Nays ... Motion to reconsider laid on the table Agreed to" isn't read as passing.
const HOUSE_FLOOR_PASSED =
  /^On (?:passage|motion to suspend the rules and (?:pass|agree to)|agreeing to the (?:resolution|conference report)|motion that the House (?:agree|concur))\b([^.]*?)\s(?:Passed|Agreed to)\b/i;
const LOC_PASSED = /^Passed\/agreed to in (House|Senate)\b/i;
// Library of Congress action codes for passage (the sync's LOC_FLOOR_CODES).
const LOC_PASSED_CODES: Record<string, "house" | "senate"> = { "8000": "house", "17000": "senate" };

/** Which chamber an action records the bill passing in, or null. */
export function passedIn(a: ActionRow): "house" | "senate" | null {
  const text = a.text.replace(/\s+/g, " ").trim();
  const loc = LOC_PASSED.exec(text);
  if (loc) return loc[1]!.toLowerCase() === "house" ? "house" : "senate";
  if (a.source_system === LOC_SOURCE && a.action_code && LOC_PASSED_CODES[a.action_code]) return LOC_PASSED_CODES[a.action_code]!;
  if (a.source_system === 0 && SENATE_PASSED.test(text)) return "senate";
  if (a.source_system === 1 || a.source_system === 2) {
    if (HOUSE_PASSED_PLAIN.test(text)) return "house";
    const m = HOUSE_FLOOR_PASSED.exec(text);
    if (m && !/\bFailed\b/i.test(m[1] ?? "")) return "house";
  }
  return null;
}

/** A passage roll call's question, and a result that says it carried. */
const PASSAGE_QUESTION = /passage|suspend the rules and (?:pass|agree)|agreeing to the (?:resolution|concurrent resolution|conference report)|concur in the (?:house|senate) amendment/i;
const CARRIED = /\b(?:passed|agreed to)\b/i;
const NOT_CARRIED = /\b(?:not|failed|rejected|defeated)\b/i;

/**
 * The chambers a bill passed up to the action that set its stage (bills.status_seq; all of them
 * when that's null): records of passage in either chamber's words or the Library of Congress
 * copy, and passage roll calls the bill's actions cite up to that point.
 */
export function passageFromActions(
  actions: readonly ActionRow[],
  statusSeq: number | null | undefined,
  votes: readonly { id: string; chamber: string; question: string | null; result: string | null }[] = [],
): Passage {
  const upTo = actions.filter((a) => statusSeq === null || statusSeq === undefined || a.seq <= statusSeq);
  const out: Passage = { house: false, senate: false };
  for (const a of upTo) {
    const c = passedIn(a);
    if (c) out[c] = true;
  }
  const cited = new Set(upTo.flatMap((a) => a.vote_ids ?? []));
  for (const v of votes) {
    if (!cited.has(v.id) || !PASSAGE_QUESTION.test(v.question ?? "")) continue;
    const r = v.result ?? "";
    if (CARRIED.test(r) && !NOT_CARRIED.test(r)) out[v.chamber === "senate" ? "senate" : "house"] = true;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Actions timeline.
// ---------------------------------------------------------------------------

export interface ActionRow {
  seq: number;
  action_date: string;
  /** 0 Senate, 1 House committee, 2 House floor, 9 Library of Congress. */
  source_system: number | null;
  action_code?: string | null;
  type?: string | null;
  text: string;
  vote_ids: string[] | null;
  /** The committees the action names (systemCodes, sorted); null when none. */
  committee_codes?: string[] | null;
}

export interface TimelineEntry {
  /** YYYY-MM-DD. */
  date: string;
  text: string;
  /** Which chamber recorded it, where the record says. */
  chamber: "house" | "senate" | null;
  /** Every stored action merged into this entry. */
  seqs: number[];
  /** Roll calls the entry cites (h-119-1-23), in order, once each. */
  voteIds: string[];
  /** This entry holds the action that set the bill's stage. */
  setsStage: boolean;
}

const LOC_SOURCE = 9;
const LOC_RESULT_PREFIX = /^(?:Passed\/agreed to in|Failed of passage\/not agreed to in) (House|Senate):?\s*/i;
const RESOLVING_PREFIX = /^Resolving differences\s*--\s*(?:House|Senate) actions:\s*/i;
// Record citations only one source appends: "(text: CR H277-278)", "(CR S240)". The Library of
// Congress copy sometimes loses the closing parenthesis.
const CITATION_SUFFIX = /\s*\((?:text|consideration|CR)\b[^()]*\)?\.?\s*$/i;

/** An action's wording with the prefixes and citations that differ between sources taken off. */
export function canonicalActionText(text: string): string {
  let out = text.replace(/\s+/g, " ").trim();
  for (let i = 0; i < 2; i++) out = out.replace(LOC_RESULT_PREFIX, "").replace(RESOLVING_PREFIX, "");
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(CITATION_SUFFIX, "");
  }
  return out.toLowerCase().replace(/\.$/, "");
}

function chamberOfAction(a: ActionRow): "house" | "senate" | null {
  if (a.source_system === 0) return "senate";
  if (a.source_system === 1 || a.source_system === 2) return "house";
  const m = LOC_RESULT_PREFIX.exec(a.text.trim());
  if (m) return m[1]!.toLowerCase() === "house" ? "house" : "senate";
  return null;
}

/**
 * A bill's actions as a timeline, oldest first (by seq). Congress.gov often records one step two
 * or three times: the chamber's own record and the Library of Congress copy, which adds a
 * "Passed/agreed to in House:" prefix and a code. Records on the same day with the same wording
 * (prefixes and record citations aside), or citing the same roll call, become one entry, shown in
 * the chamber's own words where there are any, unless they name different committees (two
 * committees marking up on one day are two entries, as in the sync's status). The entry holding `statusSeq` (bills.status_seq)
 * is marked as the one that set the stage.
 */
export function buildTimeline(actions: readonly ActionRow[], statusSeq: number | null | undefined): TimelineEntry[] {
  const entries: (TimelineEntry & { members: ActionRow[]; primary: ActionRow })[] = [];
  const byKey = new Map<string, number[]>();
  for (const a of [...actions].sort((x, y) => x.seq - y.seq)) {
    const keys = [`t|${a.action_date}|${canonicalActionText(a.text)}`, ...(a.vote_ids ?? []).map((v) => `v|${a.action_date}|${v}`)];
    // As in the sync's status (packages/sync/src/bills/status.ts, groupSteps), records naming
    // different committees are never one entry; a record naming none, like most Library of
    // Congress copies, fits any. Unlike the status, two records from one source system can be one
    // entry ("Introduced in House" twice, with two codes): a reader needs to see it once.
    const mine = committeeKey(a);
    const fits = (i: number) =>
      entries[i]!.members.every((m) => {
        const theirs = committeeKey(m);
        return theirs === "" || mine === "" || theirs === mine;
      });
    const found = keys.flatMap((k) => byKey.get(k) ?? []).find(fits);
    let index: number;
    if (found === undefined) {
      index = entries.length;
      entries.push({ date: a.action_date, text: a.text.trim(), chamber: chamberOfAction(a), seqs: [a.seq], voteIds: [], setsStage: false, members: [a], primary: a });
    } else {
      index = found;
      const e = entries[found]!;
      e.seqs.push(a.seq);
      e.members.push(a);
      e.chamber ??= chamberOfAction(a);
      // The chamber's own wording beats the Library of Congress copy.
      if (e.primary.source_system === LOC_SOURCE && a.source_system !== LOC_SOURCE && a.source_system !== null) {
        e.primary = a;
        e.text = a.text.trim();
      }
    }
    const e = entries[index]!;
    for (const v of a.vote_ids ?? []) if (!e.voteIds.includes(v)) e.voteIds.push(v);
    if (statusSeq !== null && statusSeq !== undefined && a.seq === statusSeq) e.setsStage = true;
    for (const k of keys) {
      const list = byKey.get(k) ?? [];
      if (!list.includes(index)) list.push(index);
      byKey.set(k, list);
    }
  }
  return entries.map(({ primary: _primary, members: _members, ...e }) => e);
}

/** The committees an action names, as a key; "" when it names none. */
function committeeKey(a: ActionRow): string {
  const codes = a.committee_codes ?? [];
  return codes.length === 0 ? "" : [...new Set(codes.map((c) => c.toLowerCase()))].sort().join(",");
}

/** "House roll call 23" for h-119-1-23. */
export function rollCallName(voteId: string): string {
  const m = /^([hs])-\d+-\d-(\d+)$/.exec(voteId);
  return m ? `${m[1] === "h" ? "House" : "Senate"} roll call ${m[2]}` : voteId;
}

// ---------------------------------------------------------------------------
// Members: party on a date.
// ---------------------------------------------------------------------------

export interface TermRow {
  chamber: string;
  state: string;
  party: string;
  caucus: string | null;
  start_date: string;
  end_date: string | null;
}

export interface PeriodRow {
  start_date: string;
  end_date: string | null;
  party: string;
  caucus: string | null;
}

export interface MemberRecord {
  bioguide_id: string;
  first_name: string;
  last_name: string;
  is_stub?: boolean | null;
  /** Congress.gov's photo link (lib/member-photo.ts); absent where a read doesn't ask for it. */
  depiction_url?: string | null;
  terms?: TermRow[] | null;
  party_periods?: PeriodRow[] | null;
}

/** congress-legislators' party names ("Democrat", "Independent") as the letters roll calls use. */
export function partyLetter(name: string | null | undefined): string {
  const value = (name ?? "").trim();
  const known: Record<string, string> = { Democrat: "D", Democratic: "D", Republican: "R", Independent: "I", Libertarian: "L" };
  return known[value] ?? (value.length === 1 ? value.toUpperCase() : value ? value[0]!.toUpperCase() : "?");
}

/** The row covering `date` (the latest-starting one if several), else the latest that started before it, else the latest. */
function rowOn<T extends { start_date: string; end_date: string | null }>(rows: readonly T[], date: string | null): T | null {
  const sorted = [...rows].sort((a, b) => b.start_date.localeCompare(a.start_date));
  if (!date) return sorted[0] ?? null;
  return (
    sorted.find((r) => r.start_date <= date && (r.end_date === null || date <= r.end_date)) ??
    sorted.find((r) => r.start_date <= date) ??
    sorted[0] ??
    null
  );
}

export interface Affiliation {
  /** The member's own party letter (I for an independent). */
  party: string;
  /** The party they count with: their caucus if they have one, else their party. */
  caucus: string;
  state: string | null;
}

/**
 * A member's party and caucus on a date (a bill's introduction, a cosponsor's signing), from
 * congress-legislators' dated party periods, else their term. Same rule as the votes: an
 * independent who caucuses with a party counts with it. Null for a stub member (no records yet).
 */
export function affiliationOn(member: MemberRecord, date: string | null): Affiliation | null {
  const period = rowOn(member.party_periods ?? [], date);
  const term = rowOn(member.terms ?? [], date);
  const partyName = period?.party ?? term?.party;
  if (!partyName) return null;
  const party = partyLetter(partyName);
  const caucus = partyLetter(period ? (period.caucus ?? period.party) : (term?.caucus ?? term?.party));
  return { party, caucus, state: term?.state ?? null };
}

/** "R-AL", "I*-VT"; "party not on record" for a member congress-legislators hasn't listed yet. */
export function affiliationLabel(a: Affiliation | null): string {
  if (!a) return "party not on record";
  return a.state ? memberLabel(a.party, a.caucus, a.state) : a.party !== a.caucus && a.party === "I" ? "I*" : a.party;
}

// ---------------------------------------------------------------------------
// Cosponsors.
// ---------------------------------------------------------------------------

export interface CosponsorRow {
  bioguide_id: string;
  sponsorship_date: string | null;
  is_original: boolean;
  withdrawn_date: string | null;
  member: MemberRecord | null;
}

export interface Cosponsor extends CosponsorRow {
  affiliation: Affiliation | null;
  name: string;
}

export interface CountGroup {
  caucus: string;
  n: number;
  independents: number;
}

export interface CosponsorSplit {
  current: Cosponsor[];
  withdrawn: Cosponsor[];
  /** Current cosponsors by the party they count with on the day they signed; unknown ones under "?". */
  groups: CountGroup[];
}

/**
 * Current cosponsors (original ones first, then by date signed and name) and withdrawn ones
 * apart, with the current ones counted by party.
 */
export function splitCosponsors(rows: readonly CosponsorRow[]): CosponsorSplit {
  const all: Cosponsor[] = rows.map((r) => ({
    ...r,
    affiliation: r.member ? affiliationOn(r.member, r.sponsorship_date) : null,
    name: r.member ? `${r.member.first_name} ${r.member.last_name}`.trim() : r.bioguide_id,
  }));
  const byName = (a: Cosponsor, b: Cosponsor) =>
    (a.member?.last_name ?? a.name).localeCompare(b.member?.last_name ?? b.name) || a.name.localeCompare(b.name);
  const current = all
    .filter((c) => !c.withdrawn_date)
    .sort((a, b) => Number(b.is_original) - Number(a.is_original) || (a.sponsorship_date ?? "").localeCompare(b.sponsorship_date ?? "") || byName(a, b));
  const withdrawn = all.filter((c) => c.withdrawn_date).sort((a, b) => (a.withdrawn_date ?? "").localeCompare(b.withdrawn_date ?? "") || byName(a, b));
  const by = new Map<string, CountGroup>();
  for (const c of current) {
    const caucus = c.affiliation?.caucus ?? "?";
    const g = by.get(caucus) ?? { caucus, n: 0, independents: 0 };
    g.n += 1;
    if (c.affiliation && c.affiliation.party !== c.affiliation.caucus) g.independents += 1;
    by.set(caucus, g);
  }
  return { current, withdrawn, groups: sortGroups([...by.values()]) };
}

/** "Republicans 40 · Democrats* 13" (* where independents are counted in). */
export function countText(groups: readonly CountGroup[]): string {
  return groups
    .map((g) => `${g.caucus === "?" ? "Party not on record" : groupName(g.caucus)}${g.independents && g.caucus !== "I" && g.caucus !== "?" ? "*" : ""} ${g.n}`)
    .join(" · ");
}

// ---------------------------------------------------------------------------
// Committees.
// ---------------------------------------------------------------------------

export interface CommitteeActivityRow {
  committee_code: string;
  activity: string;
  activity_date: string;
}

export interface CommitteeGroup {
  code: string;
  name: string | null;
  /**
   * A subcommittee's parent code: the committees table's where it has the code (hlqj00 sits under
   * hsju00), else from the code itself (hsvr00 for hsvr09).
   */
  parent: string | null;
  activities: { activity: string; date: string }[];
}

/** Within one day (activity is stored by date only), the usual order: referral, hearings, markup, report. */
function activityRank(activity: string): number {
  const a = activity.toLowerCase();
  if (a.startsWith("referred")) return 0;
  if (a.startsWith("hearing")) return 1;
  if (a.startsWith("markup")) return 2;
  if (a.startsWith("reported") || a.startsWith("discharged")) return 3;
  return 2;
}

/**
 * Committee activity grouped by committee, in the order each committee first acted, a
 * subcommittee right after its committee. Names (and parents) come from the committees tables where
 * they have the committee; otherwise Congress.gov's codes end in 00 for a full committee.
 */
export function groupCommittees(
  rows: readonly CommitteeActivityRow[],
  names: ReadonlyMap<string, string | { name: string; parent: string | null }> = new Map(),
): CommitteeGroup[] {
  const by = new Map<string, CommitteeGroup>();
  const sorted = [...rows].sort(
    (a, b) => a.activity_date.localeCompare(b.activity_date) || activityRank(a.activity) - activityRank(b.activity) || a.committee_code.localeCompare(b.committee_code),
  );
  for (const r of sorted) {
    const code = r.committee_code.toLowerCase();
    const known = names.get(code);
    const fromCode = /^[a-z]{4}\d\d$/.test(code) && !code.endsWith("00") ? `${code.slice(0, 4)}00` : null;
    const parent = known && typeof known === "object" ? (known.parent && known.parent !== code ? known.parent : null) : fromCode;
    const name = known === undefined ? null : typeof known === "string" ? known : known.name;
    const g = by.get(code) ?? { code, name, parent, activities: [] };
    const activity = r.activity.charAt(0).toUpperCase() + r.activity.slice(1).toLowerCase();
    if (!g.activities.some((a) => a.activity === activity && a.date === r.activity_date)) g.activities.push({ activity, date: r.activity_date });
    by.set(code, g);
  }
  const groups = [...by.values()];
  const tops = groups.filter((g) => !g.parent || !by.has(g.parent));
  return tops.flatMap((t) => [t, ...groups.filter((g) => g.parent === t.code)]);
}

// ---------------------------------------------------------------------------
// The list: search, filters and URLs.
// ---------------------------------------------------------------------------

export type BillSearch = { kind: "number"; type: BillType | null; number: number } | { kind: "title"; words: string[] } | null;

const TYPE_WORDS: Record<string, BillType> = {
  hr: "hr", s: "s", hjres: "hjres", sjres: "sjres", hconres: "hconres", sconres: "sconres", hres: "hres", sres: "sres",
};

/** At most this many words of a title search are used. */
export const MAX_SEARCH_WORDS = 6;

/**
 * What the search box asks for: a bill number ("H.R. 30", "hr30", "s.j.res 12", "30"), or words
 * that must all appear in the title. Characters that mean "any text" to the database (% _ * \)
 * are dropped, so a search can only match what it says.
 */
export function parseBillSearch(value: unknown): BillSearch {
  if (typeof value !== "string") return null;
  const q = value.normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 100);
  if (!q) return null;
  const num = /^([a-z.\s]*?)\s*(\d{1,5})$/i.exec(q);
  if (num) {
    const prefix = num[1]!.toLowerCase().replace(/[^a-z]/g, "");
    const n = Number(num[2]);
    if (n >= 1 && prefix === "") return { kind: "number", type: null, number: n };
    if (n >= 1 && TYPE_WORDS[prefix]) return { kind: "number", type: TYPE_WORDS[prefix]!, number: n };
  }
  const words = q
    .replace(/[%_*\\]/g, " ")
    .split(" ")
    .map((w) => w.trim())
    .filter((w) => w.length > 0)
    .slice(0, MAX_SEARCH_WORDS);
  return words.length ? { kind: "title", words } : null;
}

export type ChamberFilter = "all" | "house" | "senate";

export interface BillListState {
  congress: number;
  type: BillType | "all";
  stage: BillStage | "all";
  chamber: ChamberFilter;
  /** Congress.gov's policy area, exact; "" for any. */
  policy: string;
  /** A CRS legislative subject (bills.subjects), exact; "" for any. */
  subject: string;
  q: string;
  page: number;
}

/** The longest policy area name accepted from the address. */
const MAX_POLICY = 80;
/** The longest subject name accepted from the address (CRS's longest are about 70 characters). */
const MAX_SUBJECT = 120;

function pickOne<T extends string>(value: unknown, ok: (v: unknown) => v is T, fallback: T | "all"): T | "all" {
  return typeof value === "string" && ok(value) ? value : fallback;
}

/** The list's state from its query string; anything unknown falls back to the default. */
export function billListState(params: Record<string, string | string[] | undefined>, congress: number): BillListState {
  const one = (k: string) => (typeof params[k] === "string" ? (params[k] as string) : undefined);
  const chamber = one("chamber");
  const policy = (one("policy") ?? "").trim();
  const subject = (one("subject") ?? "").replace(/\s+/g, " ").trim();
  return {
    congress,
    type: pickOne(one("type"), isBillType, "all"),
    stage: pickOne(one("stage"), isBillStage, "all"),
    chamber: chamber === "house" || chamber === "senate" ? chamber : "all",
    policy: policy.length <= MAX_POLICY ? policy : "",
    subject: subject.length <= MAX_SUBJECT ? subject : "",
    // A search with nothing searchable left ("*", "%") is no search.
    q: parseBillSearch(one("q")) ? (one("q") ?? "").replace(/\s+/g, " ").trim().slice(0, 100) : "",
    page: Math.max(1, Math.min(1000, Number.parseInt(one("page") ?? "1", 10) || 1)),
  };
}

/** /bills with the given changes, leaving defaults out of the address. Any change but `page` goes back to page 1. */
export function billsHref(state: BillListState, change: Partial<BillListState>, latest: number): string {
  const next: BillListState = { ...state, page: 1, ...change };
  const q = new URLSearchParams();
  if (next.congress !== latest) q.set("congress", String(next.congress));
  if (next.type !== "all") q.set("type", next.type);
  if (next.stage !== "all") q.set("stage", next.stage);
  if (next.chamber !== "all") q.set("chamber", next.chamber);
  if (next.policy) q.set("policy", next.policy);
  if (next.subject) q.set("subject", next.subject);
  if (next.q) q.set("q", next.q);
  if (next.page !== 1) q.set("page", String(next.page));
  const s = q.toString();
  return s ? `/bills?${s}` : "/bills";
}

/** True when the list shows everything for its Congress (no filter, no search). */
export function isUnfiltered(state: BillListState): boolean {
  return state.type === "all" && state.stage === "all" && state.chamber === "all" && !state.policy && !state.subject && !state.q;
}

/** The change that clears every filter and the search, keeping the Congress. */
export const NO_FILTERS: Partial<BillListState> = { type: "all", stage: "all", chamber: "all", policy: "", subject: "", q: "" };

/**
 * A one-element Postgres array literal, quoted, for PostgREST's `cs` (contains) filter: supabase-js
 * joins an array's items with commas unquoted, so a subject with a comma or a quote would split or
 * break the filter.
 */
export function pgArrayOf(value: string): string {
  return `{"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"}`;
}

/** The bills list for one subject in a Congress (the current Congress's address leaves it out). */
export function subjectHref(subject: string, congress: number, latest: number): string {
  const q = new URLSearchParams();
  if (congress !== latest) q.set("congress", String(congress));
  q.set("subject", subject);
  return `/bills?${q.toString()}`;
}

// ---------------------------------------------------------------------------
// CRS summaries.
// ---------------------------------------------------------------------------

/**
 * A summary's blocks, from the plain text the sync stores (bill_summaries.text): blocks are
 * separated by a blank line, a block starting "# " is a wholly bold paragraph (a heading, usually
 * the bill's short title), and a run of blocks starting "• " is one list.
 */
export type SummaryBlock = { kind: "heading"; text: string } | { kind: "para"; text: string } | { kind: "list"; items: string[]; ordered: boolean };

/** An ordered list's item as stored: "• 2. text". */
const NUMBERED = /^\d{1,3}\.\s+/;

export function summaryBlocks(text: string | null | undefined): SummaryBlock[] {
  const out: SummaryBlock[] = [];
  for (const raw of (text ?? "").split(/\n{2,}/)) {
    const block = raw.trim();
    if (!block) continue;
    if (block.startsWith("# ")) out.push({ kind: "heading", text: block.slice(2).trim() });
    else if (block.startsWith("• ")) {
      const item = block.slice(2).trim();
      const last = out[out.length - 1];
      if (last?.kind === "list") last.items.push(item);
      else out.push({ kind: "list", items: [item], ordered: false });
    } else out.push({ kind: "para", text: block });
  }
  // A list whose items all carry their number is drawn numbered, without the stored numbers.
  for (const b of out) {
    if (b.kind === "list" && b.items.every((i) => NUMBERED.test(i))) {
      b.ordered = true;
      b.items = b.items.map((i) => i.replace(NUMBERED, ""));
    }
  }
  return out;
}

/** Characters shown before the rest of a long summary is folded away. */
export const SUMMARY_SHOWN_CHARS = 1500;

/**
 * Splits a summary's blocks into what shows at first and the rest, folded away: whole blocks
 * (a list counts as one) until about SUMMARY_SHOWN_CHARS, always at least one, and nothing folded
 * when the rest would be short.
 */
export function splitSummary(blocks: SummaryBlock[], shown = SUMMARY_SHOWN_CHARS): { first: SummaryBlock[]; rest: SummaryBlock[] } {
  const size = (b: SummaryBlock) => (b.kind === "list" ? b.items.join(" ").length : b.text.length);
  const total = blocks.reduce((n, b) => n + size(b), 0);
  if (total <= shown * 1.5) return { first: blocks, rest: [] };
  let used = 0;
  let i = 0;
  while (i < blocks.length && (i === 0 || used + size(blocks[i]!) <= shown)) used += size(blocks[i++]!);
  // A heading never ends what shows: the block under it shows too.
  if (blocks[i - 1]?.kind === "heading" && i < blocks.length) i += 1;
  return { first: blocks.slice(0, i), rest: blocks.slice(i) };
}

/** The topics shown at first on a bill page; the rest are folded away. */
export const TOPICS_SHOWN = 12;

/** A long title cut at a word, with an ellipsis, for the list. */
export function shortTitle(title: string | null | undefined, max = 180): string {
  const t = (title ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/** Topics grouped by first letter, for the topics page: A to Z, then anything else under "#". */
export function topicGroups<T extends { subject: string }>(topics: T[]): { key: string; letter: string; topics: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const t of topics) {
    const first = t.subject.trim().charAt(0).toUpperCase();
    const letter = /^[A-Z]$/.test(first) ? first : "#";
    const list = groups.get(letter);
    if (list) list.push(t);
    else groups.set(letter, [t]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === "#" ? 1 : b === "#" ? -1 : a.localeCompare(b)))
    .map(([letter, list]) => ({ key: letter === "#" ? "other" : letter.toLowerCase(), letter, topics: list }));
}

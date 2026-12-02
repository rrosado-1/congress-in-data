/**
 * Derived bill status: a TypeScript port of unitedstates/congress `bill_info.py`
 * (parse_bill_action and new_status_after_vote), mapped onto the site's stages.
 *
 * It reads a bill's actions oldest first, matches each against action-text patterns, and moves a
 * small state machine. It is pure: no I/O, no clock, so status can be recomputed whenever a bill's
 * actions change and tested against fixtures.
 *
 * Differences from bill_info.py, all deliberate:
 * - Library of Congress action codes (source system 9) settle chamber and result where present,
 *   and catch floor votes and laws whose wording no pattern knows.
 * - The same step recorded by two source systems (House floor and Library of Congress, Senate and
 *   Library of Congress) is read once.
 * - A roll call we hold decides pass or fail over the action's wording.
 * - A conference report needs both chambers' agreement, tracked per chamber, not "the previous
 *   status was a conference vote", so a duplicate record of one chamber's vote can't clear it.
 * - Nothing throws on surprising data: an action that can't be placed is returned in `unmapped`
 *   and leaves the stage where it was. Routine procedural actions (cosponsors, calendars, debate,
 *   motions to reconsider) are recognized and skipped, so `unmapped` only holds real unknowns.
 * - A failed cloture vote or a failed vote on the other chamber's amendment doesn't change the
 *   stage (bill_info calls these "provisional kills"); they show in `detail` only.
 * - A non-empty laws list always yields "Became law", whatever the actions say.
 */
import { voteId } from "../normalize.js";
import { sourceSystemCode } from "./parse.js";

/**
 * The site's bill stages, in the order a bill usually moves through them.
 *
 * Keys are the stored values (bills.status_stage); values are the display labels. The build plan's
 * Bill status table wasn't available when this was written, so these are the ten stages as
 * described for Phase 2 plus two end stages for resolutions that never go to the President.
 * Rename labels here freely; renaming a key needs a migration once statuses are stored.
 */
export const BILL_STAGES = {
  introduced: "Introduced",
  referred: "Referred to committee",
  reported: "Reported by committee",
  passed_one_chamber: "Passed one chamber",
  /** Also covers "resolving differences": both chambers passed it, not yet in the same form. */
  passed_both: "Passed both chambers",
  presented: "Presented to President",
  became_law: "Became law",
  /** Vetoed, including pocket vetoes and vetoes Congress tried and failed to override. */
  vetoed: "Vetoed",
  /** Both chambers overrode the veto; becomes "Became law" once the law number is recorded. */
  veto_overridden: "Veto overridden",
  failed: "Failed passage",
  /** End stage for a simple resolution (one chamber) or a concurrent resolution (both chambers). */
  agreed_to: "Agreed to",
  /** End stage for a joint resolution proposing a constitutional amendment, which skips the President. */
  sent_to_states: "Sent to the states",
} as const;

export type BillStage = keyof typeof BILL_STAGES;

export type BillType = "hr" | "s" | "hjres" | "sjres" | "hconres" | "sconres" | "hres" | "sres";

/** A roll call cited by an action, as Congress.gov's recordedVotes gives it. */
export interface RecordedVoteRef {
  /** "House" or "Senate". */
  chamber: string;
  congress: number;
  session: number;
  rollNumber: number;
}

export interface BillAction {
  /** YYYY-MM-DD. */
  date: string;
  text: string;
  /** Congress.gov actionCode. Only Library of Congress codes (source system 9) are relied on. */
  code?: string | null;
  /** 0 Senate, 1 House committee actions, 2 House floor actions, 9 Library of Congress. */
  sourceSystem?: { code: number; name?: string } | null;
  recordedVotes?: readonly RecordedVoteRef[] | null;
  /**
   * The committees the action names (systemCodes, e.g. "hsju00"). Records naming different
   * committees are never read as one step: "Committee Consideration and Mark-up Session Held" by two
   * committees on one day is two steps.
   */
  committees?: readonly string[] | null;
}

export interface BillStatusInput {
  billType: BillType;
  /** Only used to recognize a joint resolution proposing a constitutional amendment. */
  title?: string | null;
  /** Only used to find this bill in an en bloc "the following bills passed under suspension" list. */
  number?: number | null;
  /** Oldest first. */
  actions: readonly BillAction[];
  /** The item's laws list; any entry means "Became law". */
  laws?: readonly unknown[] | null;
  /** Stored roll call results by vote ID (h-119-1-123, s-119-1-45): true if it passed. */
  rollCallResults?: ReadonlyMap<string, boolean> | Readonly<Record<string, boolean>> | null;
}

export interface BillStatus {
  stage: BillStage;
  /** Date of the action that set the stage (the first action's date for "Introduced"). */
  date: string | null;
  /** Index into input.actions of the action that set the stage. */
  actionIndex: number | null;
  /**
   * The finer bill_info.py status code (PASS_BACK:SENATE, VETOED:POCKET, PROV_KILL:CLOTUREFAILED,
   * VETOED:OVERRIDE_FAIL_ORIGINATING:HOUSE...), plus PRESENTED, CLEARED and ENACTED, which
   * bill_info has no code for. Useful for checking against GovTrack and for the feed.
   */
  detail: string;
  /** Texts of actions no pattern could place, once per step. */
  unmapped: string[];
}

type ChamberLetter = "h" | "s";
type VoteType = "vote" | "vote2" | "pingpong" | "conference" | "override" | "cloture";

interface VoteEvent {
  kind: "vote";
  chamber: ChamberLetter;
  voteType: VoteType;
  /** null when neither a stored roll call, an action code nor the wording says. */
  passed: boolean | null;
  amended: boolean;
  suspension: boolean;
  /** Roll number named in the text, if any. */
  roll: number | null;
  /** A motion to table the measure: its roll call passing kills the bill, so its result isn't the bill's. */
  tabled?: boolean;
}

type Event =
  | VoteEvent
  | { kind: "introduced" | "referred" | "reported" | "cleared" | "presented" | "signed" | "tenDayRule" | "law" }
  | { kind: "vetoed"; pocket: boolean }
  | { kind: "procedural" };

// ---------------------------------------------------------------------------
// Library of Congress action codes (source system 9).
// The full list is at congress.gov/help/field-values/action-codes, which the sandbox can't reach.
// Only codes whose meaning is certain are used: 36000 is Congress.gov's own API example for
// "Became Public Law"; the floor and introduction codes are the long-standing LoC status steps.
// ---------------------------------------------------------------------------

const LOC_SOURCE = 9;
const LOC_FLOOR_CODES: Record<string, { chamber: ChamberLetter; passed: boolean }> = {
  "8000": { chamber: "h", passed: true }, // Passed/agreed to in House
  "9000": { chamber: "h", passed: false }, // Failed of passage/not agreed to in House
  "17000": { chamber: "s", passed: true }, // Passed/agreed to in Senate
  "18000": { chamber: "s", passed: false }, // Failed of passage/not agreed to in Senate
};
// 1000 and 10000 are Introduced in House and Senate. Intro-H and 1025 ("Submitted in House", for
// simple and concurrent resolutions) were seen in real 119th Congress responses; the Senate's
// counterparts to those two weren't, so Senate submissions are placed by their wording alone.
const LOC_INTRODUCED_CODES = new Set(["1000", "10000", "Intro-H", "1025"]);
const LOC_LAW_CODE = "36000"; // Became Public Law

// Library of Congress copies a floor step's text behind a prefix naming chamber and result. The
// colon is sometimes missing ("Failed of passage/not agreed to in House On motion to ...").
const LOC_RESULT_PREFIX = /^(Passed\/agreed to in|Failed of passage\/not agreed to in) (House|Senate):?\s*/i;
// Record citations that only one source system appends: "(text: CR H277-278)", "(CR S240)".
const CITATION_SUFFIX = /\s*\((?:text|consideration|CR)\b[^()]*\)\.?\s*$/i;
const RESOLVING_PREFIX = /^Resolving differences\s*--\s*(?:House|Senate) actions:\s*/i;

// ---------------------------------------------------------------------------
// Vote patterns (bill_info.py's "A House Vote" and "A Senate Vote").
// ---------------------------------------------------------------------------

const HOUSE_MOTIONS = [
  "On passage",
  "Passed House",
  "Two-thirds of the Members present having voted in the affirmative the bill is passed,?",
  "On motion to suspend the rules and pass(?: the (?:bill|joint resolution|resolution))?", // the object is sometimes left out
  "On agreeing to the (?:resolution|joint resolution|concurrent resolution|conference report)",
  "On motion to suspend the rules and agree to the (?:resolution|joint resolution|concurrent resolution|conference report|Senate amendments?(?: to the House amendments?)*)",
  "House Agreed to Senate Amendments?",
  "On motion (?:that )?the House (?:suspend the rules and )?(?:agree(?: with an amendment)? to|concur in) the Senate amendments?(?: to the (?:House|Senate) amendments?)*(?: with (?:an )?amendments?)?",
  // The House's wording when it concurs under suspension (also "... with an amendment").
  "On motion to suspend the rules and concur in the Senate amendments?(?: to the (?:House|Senate) amendments?)*(?: with (?:an )?amendments?)?",
];

const HOUSE_VOTE = new RegExp(
  `^(?<motion>${HOUSE_MOTIONS.join("|")})` +
    "(?<override>,? the objections of the President to the contrary notwithstanding\\.?)?" +
    "(?<amended>,? as amended| \\(Amended\\))?" +
    "\\.?\\s*(?<result>Passed|Failed|Not Agreed to|Agreed to|Rejected)?" +
    "\\s*(?<how>by voice vote|without objection|by unanimous consent|by (?:the Yeas and Nays|Yea-Nay Vote|recorded vote)(?::? ?\\(2/3 required\\))?(?::? ?\\d+ ?- ?\\d+(?:, ?\\d+ Present)?)?)?" +
    "\\s*(?:\\((?:Roll no\\.|Record Vote No:) ?(?<roll>\\d+)\\))?",
  "i",
);

const HOUSE_DEEMED =
  /^(?:Passed House pursuant to|House agreed to Senate amendments? (?<amended>with (?:an )?amendment )?pursuant to)|^Pursuant to the provisions of [HSCONJRES. ]+\d+, [HSCONJRES. ]+\d+ is considered passed House/i;

const HOUSE_EN_BLOC = /^Pursuant to .* the following bills passed under suspension of the rules: (?<list>.*)\.$/i;

const HOUSE_TABLED =
  /^On motion to table the measure Agreed to\s*(?:by voice vote|without objection|by (?:the Yeas and Nays|Yea-Nay Vote|recorded vote))?[^(]*(?:\((?:Roll no\.|Record Vote No:) ?(?<roll>\d+)\))?/i;

const SENATE_MOTIONS = [
  "Passed Senate",
  "Failed of passage in Senate",
  "Disagreed to in Senate",
  "(?:Concurrent )?Resolution agreed to in Senate",
  "Senate (?:agreed to|concurred in) (?:the )?(?:conference report|House amendments?(?: to the (?:Senate|House) amendments?)*)",
  "Senate receded from its amendment and concurred",
  "Cloture\\b.*?\\binvoked in Senate",
  "(?:Introduced|Received|Submitted) in the Senate, (?:read twice, |considered, |read the third time, )+and (?:passed|agreed to)",
];

const SENATE_VOTE = new RegExp(
  `^(?<motion>${SENATE_MOTIONS.join("|")})` +
    "(?<extra>,?.*?,?)\\s?" +
    "(?<how>without objection|by Unanimous Consent|by Voice Vote|(?:by )?Yea-Nay(?: Vote)?\\. \\d+\\s*-\\s*\\d+\\. Record Vote (?:No|Number): (?<roll>\\d+))",
  "i",
);

// ---------------------------------------------------------------------------
// Committee and President patterns.
// ---------------------------------------------------------------------------

const REPORTED = [
  /^Reported\b/i, // "Reported (Amended) by the Committee on ...", "Reported to Senate from the ..."
  /Committee on .*?\.\s*(?:Original measure )?reported (?:to Senate )?by/i,
  /Ordered to be Reported/i, // bill_info counts the committee's vote to report as reported
  /Committee Agreed to Seek Consideration Under Suspension of the Rules/i,
  /Committee on .*\bdischarged\b/i,
];
const REFERRED = /\breferred to\b/i;
const INTRODUCED = /^(?:Introduced|Submitted) in (?:the )?(?:House|Senate)\b/i; // simple and concurrent resolutions are "submitted"
const CLEARED = /^Cleared for White House/i;
const PRESENTED = /^Presented to President/i;
// Anchored: "Signed by President pro tempore" is the enrolled-bill signature, not the President's.
const SIGNED = /^Signed by (?:the )?President\.?\s*$/i;
const POCKET_VETOED = /Pocket Vetoed by President/i;
const VETOED = /^Vetoed by President/i;
const TEN_DAY_RULE = /Sent to Archivist of the United States unsigned/i;
const LAW = /^(?:Became )?(?:Public|Private) Law(?: No:)? ?\d+-\d+/i;

const CONST_AMENDMENT_TITLE = /^Proposing an amendment to the Constitution of the United States/i;

// ---------------------------------------------------------------------------
// Recognized actions that never change the stage. Checked after every stage pattern, so they only
// keep routine steps out of `unmapped`; anything not listed here surfaces there.
// ---------------------------------------------------------------------------

const PROCEDURAL: readonly RegExp[] = [
  /^(?:H|S)\.\s?Amdt\.\s?\d+/i, // actions on amendments (bill_info skips these too)
  /^Amendment SA \d+/i,
  /^Sponsor introductory remarks/i,
  /^(?:Mr|Ms|Mrs|Miss|Dr)\.\s/, // "Mr. Smith moved to suspend the rules and pass the bill."
  /^[A-Z][A-Z ,'.-]{2,} - /, // House floor notes: "DEBATE - ", "POSTPONED PROCEEDINGS - "
  /^The (?:House|Senate|Chair|Speaker|previous question|title|motion|bill|resolution|joint resolution|measure|Committee of the Whole|objections|veto message)\b/i,
  /^Motion to reconsider laid on the table/i,
  /^Motion (?:to|by|for)\b/i,
  /^On motion to (?:recommit|commit|instruct|refer|reconsider|table the motion|proceed)/i,
  /^On ordering the previous question/i,
  /^On agreeing to the .*amendments?\b(?! to the (?:Senate|House) amendment)/i,
  /^On motion that the (?:House (?:disagree|insist|recede|resolve|instruct)|Committee rise)/i,
  /^On (?:consideration of the|question of consideration)/i,
  /^Considered\b/i,
  /^Read (?:twice|the (?:first|second|third) time)/i,
  /^Placed on (?:the )?.*Calendar/i,
  /^Ordered (?:placed|held|to be printed)/i,
  /^(?:Received in the (?:House|Senate)|Held at the desk|Submitted in the (?:House|Senate))/i,
  /^Message on (?:House|Senate) action sent to the (?:House|Senate)/i,
  /^Messages? (?:on|from) /i,
  /^(?:Committee|Subcommittee) (?:Consideration|Hearings)/i,
  /^Subcommittee\b/i,
  /^Forwarded by Subcommittee/i,
  /Hearings held/i,
  /Requested executive comment|Executive Comment Requested|Executive Comment Received/i,
  /^(?:Rules Committee Resolution|Rule H\. ?Res\. ?\d+|Rule provides for consideration)/i,
  /^Cloture\b/i, // cloture motions filed, presented, withdrawn; cloture votes are matched earlier
  /^Measure laid before Senate/i,
  /^Unanimous[- ]consent/i,
  /^(?:Conference report|Conferees|Conference held|Conference committee|Conference papers)/i,
  /^At the conclusion of debate/i,
  /^(?:House|Senate) (?:insist|disagreed? to the|request|appoint|vitiat|ordered|conferees)/i,
  /^Signed by (?:the )?(?:Speaker|President pro tempore|Vice President|Acting President pro tempore)/i,
  /^(?:Enrolled|Measure Signed in)/i,
  /^(?:Veto message|Message on veto)/i,
  /^(?:Star Print|Supplemental report|Additional views)/i,
  /^By Senator .* filed (?:written )?report/i,
  /^Assuming first sponsorship/i,
  /^Returned to the (?:Calendar|House|Senate)/i,
  /^Pursuant to .*(?:considered as adopted|considered as read|further proceedings|proceedings .* postponed)/i,
];

// ---------------------------------------------------------------------------
// Stage machine.
// ---------------------------------------------------------------------------

/** bill_info.py status code to stage; null keeps the current stage (detail still updates). */
function stageForStatus(status: string): BillStage | null {
  if (status === "INTRODUCED") return "introduced";
  if (status === "REFERRED") return "referred";
  if (status === "REPORTED") return "reported";
  if (status.startsWith("PASS_OVER:")) return "passed_one_chamber";
  if (status === "PASSED:SIMPLERES" || status === "PASSED:CONCURRENTRES") return "agreed_to";
  if (status === "PASSED:CONSTAMEND") return "sent_to_states";
  if (status === "PASSED:BILL" || status.startsWith("PASS_BACK:") || status === "CLEARED") return "passed_both";
  if (status === "PROV_KILL:SUSPENSIONFAILED" || status.startsWith("FAIL:")) return "failed";
  if (status === "PRESENTED") return "presented";
  if (status === "PROV_KILL:VETO" || status === "VETOED:POCKET" || status.startsWith("VETOED:OVERRIDE_FAIL")) return "vetoed";
  if (status === "ENACTED:VETO_OVERRIDE") return "veto_overridden";
  if (status.startsWith("ENACTED")) return "became_law";
  // PROV_KILL:PINGPONGFAIL, PROV_KILL:CLOTUREFAILED, CONFERENCE:PASSED:*, VETOED:OVERRIDE_PASS_OVER:*
  return null;
}

const RANK: Record<BillStage, number> = {
  introduced: 0,
  referred: 1,
  reported: 2,
  failed: 2,
  passed_one_chamber: 3,
  passed_both: 4,
  presented: 5,
  vetoed: 6,
  veto_overridden: 7,
  became_law: 9,
  agreed_to: 9,
  sent_to_states: 9,
};

/** Whether a step may move the bill from `current` to `next`. Steps never move a bill backward. */
function canMove(current: BillStage, next: BillStage): boolean {
  if (next === current) return false;
  if (next === "became_law") return true;
  if (next === "failed") return current === "introduced" || current === "referred" || current === "reported" || current === "passed_one_chamber";
  if (current === "failed") return RANK[next] >= RANK.passed_one_chamber;
  return RANK[next] > RANK[current];
}

interface State {
  stage: BillStage;
  date: string | null;
  actionIndex: number | null;
  detail: string;
  conferenceAgreed: Set<ChamberLetter>;
}

/** Port of new_status_after_vote. Returns a bill_info status code, or null for no change. */
function statusAfterVote(
  vote: VoteEvent & { passed: boolean },
  billType: BillType,
  constAmendment: boolean,
  state: State,
): string | null {
  const { voteType, passed, chamber, amended, suspension } = vote;
  const side = chamber === "h" ? "HOUSE" : "SENATE";
  const finalPassage = (): string => {
    if (constAmendment) return "PASSED:CONSTAMEND";
    if (billType === "hconres" || billType === "sconres") return "PASSED:CONCURRENTRES";
    return "PASSED:BILL";
  };
  switch (voteType) {
    case "vote":
      if (passed) return billType === "hres" || billType === "sres" ? "PASSED:SIMPLERES" : `PASS_OVER:${side}`;
      return suspension ? "PROV_KILL:SUSPENSIONFAILED" : `FAIL:ORIGINATING:${side}`;
    case "vote2":
    case "pingpong":
      if (passed) return amended ? `PASS_BACK:${side}` : finalPassage();
      if (voteType === "pingpong") return "PROV_KILL:PINGPONGFAIL";
      return suspension ? "PROV_KILL:SUSPENSIONFAILED" : `FAIL:SECOND:${side}`;
    case "cloture":
      return passed ? null : "PROV_KILL:CLOTUREFAILED";
    case "override": {
      const originating = billType.startsWith(chamber);
      if (!passed) return `VETOED:OVERRIDE_FAIL_${originating ? "ORIGINATING" : "SECOND"}:${side}`;
      return originating ? `VETOED:OVERRIDE_PASS_OVER:${side}` : "ENACTED:VETO_OVERRIDE";
    }
    case "conference":
      if (!passed) return null;
      state.conferenceAgreed.add(chamber);
      return state.conferenceAgreed.size === 2 ? finalPassage() : `CONFERENCE:PASSED:${side}`;
  }
}

function setStatus(state: State, status: string, next: BillStage | null, date: string, index: number): void {
  if (next === null || next === state.stage) {
    state.detail = status;
    return;
  }
  if (!canMove(state.stage, next)) return;
  state.stage = next;
  state.detail = status;
  state.date = date;
  state.actionIndex = index;
}

// ---------------------------------------------------------------------------
// Reading actions.
// ---------------------------------------------------------------------------

/** One step of the bill: its actions from every source system that recorded it. */
interface Step {
  primary: number;
  members: number[];
  text: string;
  /** Chamber and result from a Library of Congress code or text prefix. */
  loc: { chamber: ChamberLetter; passed: boolean } | null;
  locCode: string | null;
  votes: RecordedVoteRef[];
}

function stripPrefixes(text: string): string {
  let out = text.replace(/\s+/g, " ").trim();
  for (let i = 0; i < 2; i++) out = out.replace(LOC_RESULT_PREFIX, "").replace(RESOLVING_PREFIX, "");
  return out;
}

function canonical(text: string): string {
  let out = stripPrefixes(text);
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(CITATION_SUFFIX, "");
  }
  return out.toLowerCase().replace(/\.$/, "");
}

function chamberLetter(chamber: string): ChamberLetter | null {
  const c = chamber.trim().toLowerCase();
  if (c.startsWith("h")) return "h";
  if (c.startsWith("s")) return "s";
  return null;
}

function rollKey(date: string, v: RecordedVoteRef): string {
  return `r|${date}|${chamberLetter(v.chamber)}|${v.congress}|${v.session}|${v.rollNumber}`;
}

/** Groups actions into steps, merging records of one step from different source systems. */
/** The committees an action names, as a key; "" when it names none. */
function committeeKey(action: BillAction | undefined): string {
  const codes = action?.committees ?? [];
  return codes.length === 0 ? "" : [...new Set(codes.map((c) => c.toLowerCase()))].sort().join(",");
}

function groupSteps(actions: readonly BillAction[]): Step[] {
  const steps: Step[] = [];
  const byKey = new Map<string, Step[]>();
  actions.forEach((action, index) => {
    const system = action.sourceSystem?.code;
    const committees = committeeKey(action);
    const keys = [`t|${action.date}|${canonical(action.text)}`, ...(action.recordedVotes ?? []).map((v) => rollKey(action.date, v))];
    let step: Step | undefined;
    if (system !== undefined) {
      search: for (const key of keys) {
        for (const found of byKey.get(key) ?? []) {
          // One record per source system, and no two naming different committees (a record naming
          // none, like most Library of Congress copies, fits any).
          const fits = found.members.every((m) => {
            const other = actions[m];
            const theirs = committeeKey(other);
            return other?.sourceSystem?.code !== undefined && other.sourceSystem.code !== system && (theirs === "" || committees === "" || theirs === committees);
          });
          if (fits) {
            step = found;
            break search;
          }
        }
      }
    }
    if (step) {
      step.members.push(index);
      if (system === LOC_SOURCE) step.primary = index;
    } else {
      step = { primary: index, members: [index], text: "", loc: null, locCode: null, votes: [] };
      steps.push(step);
    }
    for (const key of keys) {
      const list = byKey.get(key) ?? [];
      if (!list.includes(step)) list.push(step);
      byKey.set(key, list);
    }
  });
  for (const step of steps) {
    const primary = actions[step.primary]!;
    step.text = primary.text;
    step.votes = step.members.flatMap((m) => actions[m]?.recordedVotes ?? []);
    for (const m of step.members) {
      const a = actions[m]!;
      if (a.sourceSystem?.code !== LOC_SOURCE) continue;
      const code = a.code?.trim() ?? null;
      if (code && !step.locCode) step.locCode = code;
      const fromCode = code ? LOC_FLOOR_CODES[code] : undefined;
      if (fromCode) step.loc = fromCode;
    }
    if (!step.loc) {
      const prefix = step.members.map((m) => LOC_RESULT_PREFIX.exec(actions[m]!.text.trim())).find(Boolean);
      if (prefix) {
        step.loc = { chamber: chamberLetter(prefix[2]!)!, passed: prefix[1]!.toLowerCase().startsWith("passed") };
      }
    }
  }
  return steps;
}

function parseHouseVote(text: string, origin: ChamberLetter): VoteEvent | null {
  const m = HOUSE_VOTE.exec(text);
  if (!m?.groups) return null;
  const { motion = "", override, amended, result, how, roll } = m.groups;
  if (!result && !how && !roll) return null;
  let passed: boolean | null = null;
  if (/Passed House|House Agreed to/i.test(motion) || /the bill is passed/i.test(motion)) passed = true;
  else if (/(?:ayes|yeas) had prevailed/i.test(text)) passed = true;
  else if (result) passed = /^(?:Passed|Agreed to)$/i.test(result);

  let voteType: VoteType;
  if (override || /Two-thirds of the Members present/i.test(motion)) voteType = "override";
  else if (/(?:agree(?: with an amendment)? to|concur in) the Senate amendment|House Agreed to Senate Amendment/i.test(motion)) voteType = "pingpong";
  else if (/conference report/i.test(motion)) voteType = "conference";
  else voteType = origin === "h" ? "vote" : "vote2";

  return {
    kind: "vote",
    chamber: "h",
    voteType,
    passed,
    amended: Boolean(amended) || /agree with an amendment|with (?:an )?amendments?$/i.test(motion),
    suspension: /suspend the rules/i.test(motion),
    roll: roll ? Number(roll) : null,
  };
}

function parseSenateVote(text: string, origin: ChamberLetter): VoteEvent | null {
  const m = SENATE_VOTE.exec(text);
  if (!m?.groups) return null;
  const { motion = "", extra = "", roll } = m.groups;
  const passed = /disagreed|not invoked|failed/i.test(motion) ? false : /passed|agreed|concurred|invoked|receded/i.test(motion);
  let voteType: VoteType;
  if (/over veto/i.test(extra)) voteType = "override";
  else if (/conference report/i.test(motion)) voteType = "conference";
  else if (/^cloture/i.test(motion)) voteType = "cloture";
  else if (/Senate (?:agreed to|concurred in) (?:the )?House amendment|Senate receded/i.test(motion)) voteType = "pingpong";
  else voteType = origin === "s" ? "vote" : "vote2";
  return {
    kind: "vote",
    chamber: "s",
    voteType,
    passed,
    amended: /with amendments|with an amendment/i.test(extra),
    suspension: false,
    roll: roll ? Number(roll) : null,
  };
}

/** A vote if the en bloc list names this bill; "other" if it doesn't; "unknown" without a bill number. */
function parseEnBloc(text: string, input: BillStatusInput, origin: ChamberLetter): VoteEvent | "other" | "unknown" | null {
  const m = HOUSE_EN_BLOC.exec(text);
  if (!m?.groups) return null;
  if (input.number == null) return "unknown";
  const list = m.groups.list!
    .replace(/and the following resolutions? (?:was|were) agreed to under suspension of the rules: /i, "")
    .replace(/\band /g, "");
  const self = `${input.billType}${input.number}`;
  for (const item of list.split(/\s*(?:;|,(?! as amended))\s*/)) {
    const [id, ...rest] = item.toLowerCase().replace(/[.\s]/g, "").split(",");
    if (id === self) {
      return { kind: "vote", chamber: "h", voteType: origin === "h" ? "vote" : "vote2", passed: true, amended: rest.length > 0, suspension: false, roll: null };
    }
  }
  return "other";
}

/** What one action's wording means: an event, null if no stage pattern matches, or "unknown". */
function classifyText(text: string, input: BillStatusInput, origin: ChamberLetter): Event | "unknown" | null {
  if (/^(?:H|S)\.\s?Amdt\.\s?\d+/i.test(text)) return { kind: "procedural" };

  const vote = parseHouseVote(text, origin) ?? parseSenateVote(text, origin);
  if (vote) return vote;

  const deemed = HOUSE_DEEMED.exec(text);
  if (deemed) {
    const pingpong = /agreed to Senate amendment/i.test(text);
    return {
      kind: "vote",
      chamber: "h",
      voteType: pingpong ? "pingpong" : origin === "h" ? "vote" : "vote2",
      passed: true,
      amended: Boolean(deemed.groups?.amended) || /as amended/i.test(text),
      suspension: false,
      roll: null,
    };
  }

  const enBloc = parseEnBloc(text, input, origin);
  if (enBloc === "unknown") return "unknown";
  if (enBloc === "other") return { kind: "procedural" };
  if (enBloc) return enBloc;

  const tabled = HOUSE_TABLED.exec(text);
  if (tabled) {
    // A tabled measure is killed; bill_info treats it as failing where it stands.
    return { kind: "vote", chamber: "h", voteType: origin === "h" ? "vote" : "vote2", passed: false, amended: false, suspension: false, roll: tabled.groups?.roll ? Number(tabled.groups.roll) : null, tabled: true };
  }

  if (REPORTED.some((re) => re.test(text))) return { kind: "reported" };
  if (CLEARED.test(text)) return { kind: "cleared" };
  if (PRESENTED.test(text)) return { kind: "presented" };
  if (SIGNED.test(text)) return { kind: "signed" };
  if (POCKET_VETOED.test(text)) return { kind: "vetoed", pocket: true };
  if (VETOED.test(text)) return { kind: "vetoed", pocket: false };
  if (TEN_DAY_RULE.test(text)) return { kind: "tenDayRule" };
  if (LAW.test(text)) return { kind: "law" };
  if (REFERRED.test(text)) return { kind: "referred" };
  if (INTRODUCED.test(text)) return { kind: "introduced" };
  return null;
}

/**
 * What one step means, or null if nothing places it. Each record's wording is tried (the primary
 * first, since source systems word some steps differently), then Library of Congress codes, then
 * the procedural list.
 */
function classify(step: Step, actions: readonly BillAction[], input: BillStatusInput, origin: ChamberLetter): Event | null {
  const texts = [...new Set([step.primary, ...step.members].map((m) => stripPrefixes(actions[m]!.text)))];
  let unknown = false;
  for (const text of texts) {
    const event = classifyText(text, input, origin);
    if (event === "unknown") unknown = true;
    else if (event) return event;
  }

  // Library of Congress codes for steps whose wording no pattern knows.
  if (step.locCode === LOC_LAW_CODE) return { kind: "law" };
  if (step.locCode && LOC_INTRODUCED_CODES.has(step.locCode)) return { kind: "introduced" };
  if (step.loc) {
    const all = texts.join(" ");
    return {
      kind: "vote",
      chamber: step.loc.chamber,
      voteType: step.loc.chamber === origin ? "vote" : "vote2",
      passed: step.loc.passed,
      amended: /\bamended\b|with an amendment|with amendments/i.test(all),
      suspension: /suspend the rules/i.test(all),
      roll: null,
    };
  }

  if (unknown) return null;
  if (texts.some((text) => PROCEDURAL.some((re) => re.test(text)))) return { kind: "procedural" };
  return null;
}

function lookupResult(results: BillStatusInput["rollCallResults"], id: string): boolean | undefined {
  if (!results) return undefined;
  if (results instanceof Map) return results.get(id);
  return Object.prototype.hasOwnProperty.call(results, id) ? (results as Record<string, boolean>)[id] : undefined;
}

/** The stored result of the roll call this vote step cites, if we hold it. */
function storedResult(vote: VoteEvent, step: Step, results: BillStatusInput["rollCallResults"]): boolean | undefined {
  const inChamber = step.votes.filter((v) => chamberLetter(v.chamber) === vote.chamber);
  const cited = vote.roll !== null ? inChamber.filter((v) => v.rollNumber === vote.roll) : inChamber.length === 1 ? inChamber : [];
  for (const v of [...cited].reverse()) {
    const result = lookupResult(results, voteId(vote.chamber === "h" ? "house" : "senate", v.congress, v.session, v.rollNumber));
    if (result !== undefined) return result;
  }
  return undefined;
}

/**
 * Derives a bill's stage from its type, actions (oldest first) and laws list.
 * An action no pattern can place leaves the stage unchanged and is listed in `unmapped`.
 *
 * Actions whose dates aren't oldest first are put in date order first, keeping the given order
 * within a day (a stable sort, so stored rows stay in seq order); actionIndex still points into
 * input.actions. Congress.gov's order is stored as is, so one bill listed out of order mustn't
 * fail every store and recompute.
 */
export function deriveBillStatus(input: BillStatusInput): BillStatus {
  const order = input.actions.map((_, i) => i);
  if (input.actions.some((a, i) => i > 0 && a.date < input.actions[i - 1]!.date)) {
    order.sort((a, b) => (input.actions[a]!.date < input.actions[b]!.date ? -1 : input.actions[a]!.date > input.actions[b]!.date ? 1 : a - b));
    const status = deriveInOrder({ ...input, actions: order.map((i) => input.actions[i]!) });
    return { ...status, actionIndex: status.actionIndex === null ? null : order[status.actionIndex]! };
  }
  return deriveInOrder(input);
}

function deriveInOrder(input: BillStatusInput): BillStatus {
  const { actions, billType } = input;
  const origin: ChamberLetter = billType.startsWith("h") ? "h" : "s";
  const constAmendment = (billType === "hjres" || billType === "sjres") && CONST_AMENDMENT_TITLE.test(input.title?.trim() ?? "");
  const steps = groupSteps(actions);

  const state: State = {
    stage: "introduced",
    date: actions[0]?.date ?? null,
    actionIndex: steps[0]?.primary ?? null,
    detail: "INTRODUCED",
    conferenceAgreed: new Set(),
  };
  const unmapped: string[] = [];

  for (const step of steps) {
    const index = step.primary;
    const date = actions[index]!.date;
    const event = classify(step, actions, input, origin);
    if (!event) {
      unmapped.push(step.text);
      continue;
    }
    switch (event.kind) {
      case "procedural":
      case "introduced":
        break;
      case "referred":
        if (state.stage === "introduced") setStatus(state, "REFERRED", "referred", date, index);
        break;
      case "reported":
        if (state.stage === "introduced" || state.stage === "referred") setStatus(state, "REPORTED", "reported", date, index);
        break;
      case "cleared":
        setStatus(state, "CLEARED", "passed_both", date, index);
        break;
      case "presented":
        setStatus(state, "PRESENTED", "presented", date, index);
        break;
      case "signed":
        setStatus(state, "ENACTED:SIGNED", "became_law", date, index);
        break;
      case "tenDayRule":
        setStatus(state, "ENACTED:TENDAYRULE", "became_law", date, index);
        break;
      case "vetoed":
        setStatus(state, event.pocket ? "VETOED:POCKET" : "PROV_KILL:VETO", "vetoed", date, index);
        break;
      case "law": {
        // After signature this is the administrative last step; after a veto it means the override
        // steps were missed or have just completed.
        if (state.stage === "became_law") break;
        const status = state.stage === "vetoed" || state.stage === "veto_overridden" ? "ENACTED:VETO_OVERRIDE" : "ENACTED";
        setStatus(state, status, "became_law", date, index);
        break;
      }
      case "vote": {
        const stored = event.tabled ? undefined : storedResult(event, step, input.rollCallResults);
        const passed = stored ?? (step.loc?.chamber === event.chamber ? step.loc.passed : event.passed);
        if (passed === null) {
          unmapped.push(step.text);
          break;
        }
        const status = statusAfterVote({ ...event, passed }, billType, constAmendment, state);
        if (status) setStatus(state, status, stageForStatus(status), date, index);
        break;
      }
    }
  }

  if ((input.laws?.length ?? 0) > 0 && state.stage !== "became_law") {
    const last = actions.length - 1;
    state.stage = "became_law";
    state.detail = state.detail === "ENACTED:VETO_OVERRIDE" || state.detail.startsWith("VETOED") || state.detail === "PROV_KILL:VETO" ? "ENACTED:VETO_OVERRIDE" : "ENACTED";
    state.date = last >= 0 ? actions[last]!.date : null;
    state.actionIndex = last >= 0 ? last : null;
  }

  return { stage: state.stage, date: state.date, actionIndex: state.actionIndex, detail: state.detail, unmapped };
}

// ---------------------------------------------------------------------------
// Congress.gov adapter.
// ---------------------------------------------------------------------------

/** One item of Congress.gov's /bill/{congress}/{type}/{number}/actions response. */
export interface CongressGovAction {
  actionDate: string;
  text: string;
  actionCode?: string | null;
  type?: string | null;
  /** Senate actions come as { name: "Senate" } with no code. */
  sourceSystem?: { code?: number | null; name?: string | null } | null;
  recordedVotes?: ReadonlyArray<{ chamber: string; congress: number; sessionNumber: number; rollNumber: number }> | null;
  committees?: ReadonlyArray<{ systemCode?: string | null }> | null;
}

/** The committees' systemCodes, lower case, sorted, once each; undefined when none (as PR 5 stores them). */
function committeesOf(items: CongressGovAction["committees"]): string[] | undefined {
  const codes = [...new Set((items ?? []).map((c) => c.systemCode?.trim().toLowerCase()).filter((c): c is string => !!c))].sort();
  return codes.length > 0 ? codes : undefined;
}

/** The source system with its code filled in from the name where Congress.gov leaves it out. */
function sourceSystemOf(system: CongressGovAction["sourceSystem"]): BillAction["sourceSystem"] {
  if (!system) return null;
  const name = system.name?.trim() || null;
  const code = typeof system.code === "number" ? system.code : sourceSystemCode(name);
  if (code === null) return null;
  return name ? { code, name } : { code };
}

/** Converts Congress.gov's actions (newest first, as the API returns them) to oldest-first BillActions. */
export function actionsFromCongressGov(items: readonly CongressGovAction[]): BillAction[] {
  return items
    .map((item): BillAction => {
      const committees = committeesOf(item.committees);
      return {
        date: item.actionDate,
        text: item.text,
        code: item.actionCode ?? null,
        sourceSystem: sourceSystemOf(item.sourceSystem),
        recordedVotes: (item.recordedVotes ?? []).map((v) => ({
          chamber: v.chamber,
          congress: v.congress,
          session: v.sessionNumber,
          rollNumber: v.rollNumber,
        })),
        ...(committees ? { committees } : {}),
      };
    })
    .reverse();
}

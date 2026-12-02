import { describe, expect, it } from "vitest";
import {
  BILL_STAGES,
  actionsFromCongressGov,
  deriveBillStatus,
  type BillAction,
  type BillStage,
  type BillStatusInput,
  type BillType,
} from "../src/bills/status.js";

const BEFORE = "2025-02-01";
const ON = "2025-03-01";

const HOUSE_FLOOR = { code: 2, name: "House floor actions" };
const LOC = { code: 9, name: "Library of Congress" };
const SENATE = { code: 0, name: "Senate" };

const houseRoll = (rollNumber: number) => ({ chamber: "House", congress: 119, session: 1, rollNumber });
const senateRoll = (rollNumber: number) => ({ chamber: "Senate", congress: 119, session: 1, rollNumber });

const act = (text: string, extra: Partial<BillAction> = {}): BillAction => ({ date: ON, text, ...extra });

// Histories that put a bill at a known stage before the action under test.
const H_INTRO = ["Introduced in House"];
const S_INTRO = ["Introduced in Senate"];
const H_REFERRED = [...H_INTRO, "Referred to the House Committee on the Judiciary."];
const S_REFERRED = [...S_INTRO, "Read twice and referred to the Committee on Finance."];
const H_PASSED_HOUSE = [...H_REFERRED, "On passage Passed by recorded vote: 220 - 211 (Roll no. 123)."];
const S_PASSED_SENATE = [...S_REFERRED, "Passed Senate without amendment by Unanimous Consent."];
const H_SENATE_AMENDED = [...H_PASSED_HOUSE, "Passed Senate with an amendment by Yea-Nay Vote. 51 - 49. Record Vote Number: 45."];
const H_PRESENTED = [...H_PASSED_HOUSE, "Passed Senate without amendment by Unanimous Consent.", "Presented to President."];
const H_VETOED = [...H_PRESENTED, "Vetoed by President."];
const S_VETOED = [...S_PASSED_SENATE, "On passage Passed by the Yeas and Nays: 230 - 200 (Roll no. 140).", "Presented to President.", "Vetoed by President."];
const HRES_REFERRED = [...H_INTRO, "Referred to the House Committee on Rules."];

function derive(billType: BillType, before: readonly string[], action: BillAction | string, extra: Partial<BillStatusInput> = {}) {
  const actions = [...before.map((text) => ({ date: BEFORE, text })), typeof action === "string" ? act(action) : action];
  return deriveBillStatus({ billType, actions, ...extra });
}

interface Case {
  name: string;
  type: BillType;
  before: readonly string[];
  action: BillAction | string;
  stage: BillStage;
  detail?: string;
  /** Whether the tested action set the stage (date ON) or left it where it was. */
  moves?: boolean;
  extra?: Partial<BillStatusInput>;
}

const cases: Case[] = [
  // House votes
  { name: "House passage by recorded vote", type: "hr", before: H_REFERRED, action: "On passage Passed by recorded vote: 220 - 211 (Roll no. 123).", stage: "passed_one_chamber", detail: "PASS_OVER:HOUSE" },
  { name: "House passage fails", type: "hr", before: H_REFERRED, action: "On passage Failed by recorded vote: 200 - 230 (Roll no. 124).", stage: "failed", detail: "FAIL:ORIGINATING:HOUSE" },
  { name: "Passed House (Amended) by voice vote", type: "hr", before: H_REFERRED, action: "Passed House (Amended) by voice vote.", stage: "passed_one_chamber", detail: "PASS_OVER:HOUSE" },
  {
    name: "suspension passage, as amended",
    type: "hr",
    before: H_REFERRED,
    action: "On motion to suspend the rules and pass the bill, as amended Agreed to by the Yeas and Nays: (2/3 required): 400 - 10 (Roll no. 55).",
    stage: "passed_one_chamber",
    detail: "PASS_OVER:HOUSE",
  },
  {
    name: "suspension fails",
    type: "hr",
    before: H_REFERRED,
    action: "On motion to suspend the rules and pass the bill Failed by the Yeas and Nays: (2/3 required): 250 - 170 (Roll no. 77).",
    stage: "failed",
    detail: "PROV_KILL:SUSPENSIONFAILED",
  },
  { name: "House passes a Senate bill by voice vote", type: "s", before: S_PASSED_SENATE, action: "On motion to suspend the rules and pass the bill Agreed to by voice vote.", stage: "passed_both", detail: "PASSED:BILL" },
  { name: "House passes a Senate bill without objection", type: "s", before: S_PASSED_SENATE, action: "On passage Passed without objection.", stage: "passed_both", detail: "PASSED:BILL" },
  { name: "House passes a Senate bill as amended", type: "s", before: S_PASSED_SENATE, action: "On motion to suspend the rules and pass the bill, as amended Agreed to by voice vote.", stage: "passed_both", detail: "PASS_BACK:HOUSE" },
  { name: "House fails a Senate bill", type: "s", before: S_PASSED_SENATE, action: "On passage Failed by the Yeas and Nays: 200 - 225 (Roll no. 150).", stage: "failed", detail: "FAIL:SECOND:HOUSE" },
  { name: "simple resolution agreed to", type: "hres", before: HRES_REFERRED, action: "On agreeing to the resolution Agreed to by recorded vote: 215 - 210 (Roll no. 99).", stage: "agreed_to", detail: "PASSED:SIMPLERES" },
  { name: "simple resolution, as amended, by voice vote", type: "hres", before: HRES_REFERRED, action: "On agreeing to the resolution, as amended Agreed to by voice vote.", stage: "agreed_to" },
  { name: "simple resolution fails", type: "hres", before: HRES_REFERRED, action: "On agreeing to the resolution Failed by the Yeas and Nays: 200 - 215 (Roll no. 98).", stage: "failed", detail: "FAIL:ORIGINATING:HOUSE" },
  { name: "concurrent resolution agreed to in House first", type: "hconres", before: H_INTRO, action: "On motion to suspend the rules and agree to the resolution Agreed to by voice vote.", stage: "passed_one_chamber", detail: "PASS_OVER:HOUSE" },
  {
    name: "Senate concurrent resolution agreed to in House",
    type: "sconres",
    before: [...S_INTRO, "Submitted in the Senate, considered, and agreed to without amendment by Unanimous Consent."],
    action: "On agreeing to the concurrent resolution Agreed to without objection.",
    stage: "agreed_to",
    detail: "PASSED:CONCURRENTRES",
  },
  { name: "House agrees to the Senate amendment", type: "hr", before: H_SENATE_AMENDED, action: "On motion that the House agree to the Senate amendment Agreed to by the Yeas and Nays: 300 - 120 (Roll no. 210).", stage: "passed_both", detail: "PASSED:BILL", moves: false },
  { name: "House concurs in the Senate amendment", type: "hr", before: H_SENATE_AMENDED, action: "On motion that the House concur in the Senate amendment Agreed to without objection.", stage: "passed_both", detail: "PASSED:BILL", moves: false },
  { name: "House agrees with an amendment", type: "hr", before: H_SENATE_AMENDED, action: "On motion that the House agree with an amendment to the Senate amendment Agreed to by voice vote.", stage: "passed_both", detail: "PASS_BACK:HOUSE", moves: false },
  { name: "House concurs with an amendment", type: "hr", before: H_SENATE_AMENDED, action: "On motion that the House concur in the Senate amendment with an amendment Agreed to by the Yeas and Nays: 215 - 210 (Roll no. 215).", stage: "passed_both", detail: "PASS_BACK:HOUSE", moves: false },
  { name: "House rejects the Senate amendment", type: "hr", before: H_SENATE_AMENDED, action: "On motion that the House agree to the Senate amendment Failed by the Yeas and Nays: 200 - 220 (Roll no. 211).", stage: "passed_both", detail: "PROV_KILL:PINGPONGFAIL", moves: false },
  { name: "House concurs in the Senate amendment under suspension", type: "hr", before: H_SENATE_AMENDED, action: "On motion to suspend the rules and concur in the Senate amendment Agreed to by the Yeas and Nays: (2/3 required): 390 - 20 (Roll no. 230).", stage: "passed_both", detail: "PASSED:BILL", moves: false },
  { name: "House concurs with an amendment under suspension", type: "hr", before: H_SENATE_AMENDED, action: "On motion to suspend the rules and concur in the Senate amendment with an amendment Agreed to by voice vote.", stage: "passed_both", detail: "PASS_BACK:HOUSE", moves: false },
  {
    name: "concurrent resolution: House concurs in the Senate amendment under suspension",
    type: "hconres",
    before: [...H_INTRO, "On motion to suspend the rules and agree to the resolution Agreed to by voice vote.", "Resolution agreed to in Senate with an amendment by Unanimous Consent."],
    action: "On motion to suspend the rules and concur in the Senate amendment Agreed to by voice vote.",
    stage: "agreed_to",
    detail: "PASSED:CONCURRENTRES",
  },
  { name: "House agrees to the Senate amendment under suspension", type: "hr", before: H_SENATE_AMENDED, action: "On motion to suspend the rules and agree to the Senate amendment Agreed to by voice vote.", stage: "passed_both", detail: "PASSED:BILL", moves: false },
  { name: "House agrees to a conference report first", type: "hr", before: H_SENATE_AMENDED, action: "On agreeing to the conference report Agreed to by the Yeas and Nays: 300 - 120 (Roll no. 250).", stage: "passed_both", detail: "CONFERENCE:PASSED:HOUSE", moves: false },
  {
    name: "House overrides first on a House bill",
    type: "hr",
    before: H_VETOED,
    action: "On passage, the objections of the President to the contrary notwithstanding Passed by the Yeas and Nays: (2/3 required): 300 - 120 (Roll no. 200).",
    stage: "vetoed",
    detail: "VETOED:OVERRIDE_PASS_OVER:HOUSE",
    moves: false,
  },
  {
    name: "House override fails on a House bill",
    type: "hr",
    before: H_VETOED,
    action: "On passage, the objections of the President to the contrary notwithstanding Failed by the Yeas and Nays: (2/3 required): 250 - 180 (Roll no. 201).",
    stage: "vetoed",
    detail: "VETOED:OVERRIDE_FAIL_ORIGINATING:HOUSE",
    moves: false,
  },
  {
    name: "House completes an override of a Senate bill",
    type: "s",
    before: [...S_VETOED, "Passed Senate over veto by Yea-Nay Vote. 70 - 28. Record Vote Number: 80."],
    action: "Two-thirds of the Members present having voted in the affirmative the bill is passed, the objections of the President to the contrary notwithstanding by the Yeas and Nays: 300 - 120 (Roll no. 202).",
    stage: "veto_overridden",
    detail: "ENACTED:VETO_OVERRIDE",
  },
  { name: "passed House pursuant to a rule", type: "hr", before: H_REFERRED, action: "Passed House pursuant to H. Res. 25.", stage: "passed_one_chamber", detail: "PASS_OVER:HOUSE" },
  { name: "considered passed House", type: "hr", before: H_INTRO, action: "Pursuant to the provisions of H. Res. 5, H.R. 26 is considered passed House.", stage: "passed_one_chamber" },
  { name: "House agreed to Senate amendment pursuant to a rule", type: "hr", before: H_SENATE_AMENDED, action: "House agreed to Senate amendment pursuant to H. Res. 100.", stage: "passed_both", detail: "PASSED:BILL", moves: false },
  {
    name: "en bloc suspension list naming this bill",
    type: "hr",
    before: H_REFERRED,
    action: "Pursuant to section 2 of H. Res. 1020, the following bills passed under suspension of the rules: H.R. 100; H.R. 200, as amended; and H.R. 300.",
    stage: "passed_one_chamber",
    extra: { number: 200 },
  },
  { name: "measure tabled", type: "hres", before: H_INTRO, action: "On motion to table the measure Agreed to by the Yeas and Nays: 250 - 170 (Roll no. 80).", stage: "failed", detail: "FAIL:ORIGINATING:HOUSE" },

  // Senate votes
  { name: "Senate passage by unanimous consent", type: "s", before: S_REFERRED, action: "Passed Senate without amendment by Unanimous Consent.", stage: "passed_one_chamber", detail: "PASS_OVER:SENATE" },
  { name: "Senate passage by roll call", type: "s", before: S_REFERRED, action: "Passed Senate with an amendment by Yea-Nay Vote. 51 - 49. Record Vote Number: 45.", stage: "passed_one_chamber", detail: "PASS_OVER:SENATE" },
  { name: "Senate passes a House bill with an amendment", type: "hr", before: H_PASSED_HOUSE, action: "Passed Senate with an amendment by Yea-Nay Vote. 51 - 49. Record Vote Number: 45.", stage: "passed_both", detail: "PASS_BACK:SENATE" },
  { name: "Senate passes a House bill unchanged", type: "hr", before: H_PASSED_HOUSE, action: "Passed Senate without amendment by Voice Vote.", stage: "passed_both", detail: "PASSED:BILL" },
  { name: "Senate passage fails", type: "s", before: S_REFERRED, action: "Failed of passage in Senate by Yea-Nay Vote. 48 - 52. Record Vote Number: 46.", stage: "failed", detail: "FAIL:ORIGINATING:SENATE" },
  { name: "Senate fails a House bill", type: "hr", before: H_PASSED_HOUSE, action: "Failed of passage in Senate by Yea-Nay Vote. 48 - 52. Record Vote Number: 47.", stage: "failed", detail: "FAIL:SECOND:SENATE" },
  { name: "Senate resolution agreed to", type: "sres", before: S_REFERRED, action: "Resolution agreed to in Senate without amendment and with a preamble by Unanimous Consent.", stage: "agreed_to", detail: "PASSED:SIMPLERES" },
  { name: "Senate resolution submitted and agreed to", type: "sres", before: [], action: "Submitted in the Senate, considered, and agreed to without amendment and with a preamble by Unanimous Consent.", stage: "agreed_to" },
  { name: "Senate resolution disagreed to", type: "sres", before: S_REFERRED, action: "Disagreed to in Senate by Voice Vote.", stage: "failed", detail: "FAIL:ORIGINATING:SENATE" },
  {
    name: "Senate agrees to a House concurrent resolution",
    type: "hconres",
    before: [...H_INTRO, "On agreeing to the resolution Agreed to by voice vote."],
    action: "Received in the Senate, considered, and agreed to without amendment by Unanimous Consent.",
    stage: "agreed_to",
    detail: "PASSED:CONCURRENTRES",
  },
  { name: "introduced and passed the same day", type: "s", before: [], action: "Introduced in the Senate, read twice, considered, read the third time, and passed without amendment by Unanimous Consent.", stage: "passed_one_chamber" },
  {
    name: "Senate completes a conference report",
    type: "hr",
    before: [...H_SENATE_AMENDED, "On agreeing to the conference report Agreed to by the Yeas and Nays: 300 - 120 (Roll no. 250)."],
    action: "Senate agreed to conference report by Yea-Nay Vote. 65 - 35. Record Vote Number: 120.",
    stage: "passed_both",
    detail: "PASSED:BILL",
    moves: false,
  },
  { name: "Senate agrees to the conference report first", type: "hr", before: H_SENATE_AMENDED, action: "Senate agreed to conference report by Unanimous Consent.", stage: "passed_both", detail: "CONFERENCE:PASSED:SENATE", moves: false },
  {
    name: "Senate concurs in the House amendment",
    type: "s",
    before: [...S_PASSED_SENATE, "On motion to suspend the rules and pass the bill, as amended Agreed to by voice vote."],
    action: "Senate concurred in the House amendment by Unanimous Consent.",
    stage: "passed_both",
    detail: "PASSED:BILL",
    moves: false,
  },
  { name: "Senate agrees to the House amendment with an amendment", type: "hr", before: H_SENATE_AMENDED, action: "Senate agreed to the House amendment to the Senate amendment with an amendment (SA 123) by Unanimous Consent.", stage: "passed_both", detail: "PASS_BACK:SENATE", moves: false },
  { name: "Senate recedes and concurs", type: "hr", before: H_SENATE_AMENDED, action: "Senate receded from its amendment and concurred in the House amendment by Unanimous Consent.", stage: "passed_both", detail: "PASSED:BILL", moves: false },
  { name: "cloture not invoked", type: "s", before: S_REFERRED, action: "Cloture on the motion to proceed to the measure not invoked in Senate by Yea-Nay Vote. 45 - 52. Record Vote Number: 30.", stage: "referred", detail: "PROV_KILL:CLOTUREFAILED", moves: false },
  { name: "cloture invoked", type: "s", before: S_REFERRED, action: "Cloture on the bill invoked in Senate by Yea-Nay Vote. 62 - 35. Record Vote Number: 31.", stage: "referred", detail: "REFERRED", moves: false },
  { name: "Senate overrides first on a Senate bill", type: "s", before: S_VETOED, action: "Passed Senate over veto by Yea-Nay Vote. 70 - 28. Record Vote Number: 80.", stage: "vetoed", detail: "VETOED:OVERRIDE_PASS_OVER:SENATE", moves: false },
  { name: "Senate override fails", type: "s", before: S_VETOED, action: "Failed of passage in Senate over veto by Yea-Nay Vote. 55 - 45. Record Vote Number: 81.", stage: "vetoed", detail: "VETOED:OVERRIDE_FAIL_ORIGINATING:SENATE", moves: false },
  {
    name: "Senate completes an override of a House bill",
    type: "hr",
    before: [...H_VETOED, "On passage, the objections of the President to the contrary notwithstanding Passed by the Yeas and Nays: (2/3 required): 300 - 120 (Roll no. 200)."],
    action: "Passed Senate over veto by Yea-Nay Vote. 70 - 28. Record Vote Number: 82.",
    stage: "veto_overridden",
    detail: "ENACTED:VETO_OVERRIDE",
  },

  // Committees
  { name: "House referral", type: "hr", before: H_INTRO, action: "Referred to the House Committee on the Judiciary.", stage: "referred", detail: "REFERRED" },
  { name: "Senate referral", type: "s", before: S_INTRO, action: "Read twice and referred to the Committee on Finance.", stage: "referred" },
  { name: "subcommittee referral", type: "hr", before: H_INTRO, action: "Referred to the Subcommittee on Health.", stage: "referred" },
  { name: "referral in the second chamber doesn't move a bill back", type: "hr", before: H_PASSED_HOUSE, action: "Received in the Senate and Read twice and referred to the Committee on Finance.", stage: "passed_one_chamber", moves: false },
  { name: "House committee report", type: "hr", before: H_REFERRED, action: "Reported (Amended) by the Committee on Energy and Commerce. H. Rept. 119-45.", stage: "reported", detail: "REPORTED" },
  { name: "Senate committee report", type: "s", before: S_REFERRED, action: "Committee on Finance. Reported by Senator Doe with an amendment in the nature of a substitute. With written report No. 119-5.", stage: "reported" },
  { name: "Senate original measure", type: "s", before: [], action: "Committee on Armed Services. Original measure reported to Senate by Senator Roe. With written report No. 119-39.", stage: "reported" },
  { name: "ordered to be reported", type: "hr", before: H_REFERRED, action: "Ordered to be Reported (Amended) by the Yeas and Nays: 30 - 20.", stage: "reported" },
  { name: "Senate committee discharged", type: "s", before: S_REFERRED, action: "Senate Committee on the Judiciary discharged by Unanimous Consent.", stage: "reported" },
  { name: "report in the second chamber doesn't move a bill back", type: "hr", before: H_PASSED_HOUSE, action: "Committee on Finance. Reported by Senator Doe without amendment. Without written report.", stage: "passed_one_chamber", moves: false },

  // President
  { name: "cleared for White House", type: "hr", before: H_PASSED_HOUSE, action: "Cleared for White House.", stage: "passed_both", detail: "CLEARED" },
  { name: "presented", type: "hr", before: [...H_PASSED_HOUSE, "Passed Senate without amendment by Unanimous Consent."], action: "Presented to President.", stage: "presented", detail: "PRESENTED" },
  { name: "signed", type: "hr", before: H_PRESENTED, action: "Signed by President.", stage: "became_law", detail: "ENACTED:SIGNED" },
  { name: "signed by the President pro tempore is not the President", type: "hr", before: [...H_PASSED_HOUSE, "Passed Senate without amendment by Unanimous Consent."], action: "Signed by President pro tempore.", stage: "passed_both", moves: false },
  { name: "pocket veto", type: "hr", before: H_PRESENTED, action: "Pocket Vetoed by President.", stage: "vetoed", detail: "VETOED:POCKET" },
  { name: "veto", type: "hr", before: H_PRESENTED, action: "Vetoed by President.", stage: "vetoed", detail: "PROV_KILL:VETO" },
  { name: "ten-day rule", type: "hr", before: H_PRESENTED, action: "Sent to Archivist of the United States unsigned.", stage: "became_law", detail: "ENACTED:TENDAYRULE" },
  { name: "public law without a signature action", type: "hr", before: H_PRESENTED, action: "Became Public Law No: 119-12.", stage: "became_law", detail: "ENACTED" },
  { name: "private law", type: "hr", before: H_PRESENTED, action: "Became Private Law No: 119-1.", stage: "became_law" },
  { name: "public law after a veto", type: "hr", before: H_VETOED, action: "Became Public Law No: 119-40.", stage: "became_law", detail: "ENACTED:VETO_OVERRIDE" },
  { name: "public law after signature keeps the signing date", type: "hr", before: [...H_PRESENTED, "Signed by President."], action: "Became Public Law No: 119-12.", stage: "became_law", detail: "ENACTED:SIGNED", moves: false },

  // Library of Congress codes
  {
    name: "LoC prefix and code on a House vote",
    type: "hr",
    before: H_REFERRED,
    action: act("Passed/agreed to in House: On passage Passed by recorded vote: 220 - 211 (Roll no. 123).", { code: "8000", sourceSystem: LOC }),
    stage: "passed_one_chamber",
  },
  {
    name: "LoC code places unknown House wording as passed",
    type: "hr",
    before: H_REFERRED,
    action: act("Passed/agreed to in House: The bill was adopted by a procedure nobody has seen.", { code: "8000", sourceSystem: LOC }),
    stage: "passed_one_chamber",
    detail: "PASS_OVER:HOUSE",
  },
  {
    name: "LoC code places unknown House wording as failed",
    type: "hr",
    before: H_REFERRED,
    action: act("Failed of passage/not agreed to in House: The bill was rejected by a procedure nobody has seen.", { code: "9000", sourceSystem: LOC }),
    stage: "failed",
  },
  {
    name: "LoC code places unknown Senate wording",
    type: "hr",
    before: H_PASSED_HOUSE,
    action: act("Passed/agreed to in Senate: Measure adopted in Senate by an unusual procedure.", { code: "17000", sourceSystem: LOC }),
    stage: "passed_both",
  },
  { name: "LoC code 36000", type: "hr", before: H_PRESENTED, action: act("Enacted (unusual wording).", { code: "36000", sourceSystem: LOC }), stage: "became_law" },
  {
    name: "LoC code outranks the wording",
    type: "hr",
    before: H_REFERRED,
    action: act("Passed/agreed to in House: On passage Passed by voice vote.", { code: "9000", sourceSystem: LOC }),
    stage: "failed",
  },

  // Stored roll calls
  {
    name: "stored roll call decides a vote with no result word",
    type: "hr",
    before: H_REFERRED,
    action: act("On motion to suspend the rules and pass the bill, as amended (Roll no. 300).", { recordedVotes: [houseRoll(300)] }),
    stage: "failed",
    detail: "PROV_KILL:SUSPENSIONFAILED",
    extra: { rollCallResults: { "h-119-1-300": false } },
  },
  {
    name: "stored roll call outranks the wording",
    type: "hr",
    before: H_REFERRED,
    action: act("On passage Passed by recorded vote: 212 - 214 (Roll no. 301).", { recordedVotes: [houseRoll(301)] }),
    stage: "failed",
    extra: { rollCallResults: new Map([["h-119-1-301", false]]) },
  },
  {
    name: "stored Senate roll call",
    type: "s",
    before: S_REFERRED,
    action: act("Failed of passage in Senate by Yea-Nay Vote. 50 - 49. Record Vote Number: 60.", { recordedVotes: [senateRoll(60)] }),
    stage: "passed_one_chamber",
    extra: { rollCallResults: { "s-119-1-60": true } },
  },
  {
    name: "a roll call we don't hold leaves the wording in charge",
    type: "hr",
    before: H_REFERRED,
    action: act("On passage Passed by recorded vote: 220 - 211 (Roll no. 302).", { recordedVotes: [houseRoll(302)] }),
    stage: "passed_one_chamber",
    extra: { rollCallResults: { "h-119-1-999": false } },
  },
];

describe("deriveBillStatus, one action at a time", () => {
  it.each(cases)("$name", ({ type, before, action, stage, detail, moves = true, extra }) => {
    const status = derive(type, before, action, extra);
    expect(status.unmapped).toEqual([]);
    expect(status.stage).toBe(stage);
    if (detail) expect(status.detail).toBe(detail);
    if (moves) {
      expect(status.date).toBe(ON);
      expect(status.actionIndex).toBe(before.length);
    } else {
      expect(status.actionIndex).toBeLessThan(before.length);
    }
  });
});

describe("deriveBillStatus, constitutional amendments", () => {
  const title = "Proposing an amendment to the Constitution of the United States relative to the term of office of Members of Congress.";
  const passedHouse = [...H_INTRO, "On passage Passed by the Yeas and Nays: (2/3 required): 300 - 120 (Roll no. 40)."];
  const senate = "Passed Senate without amendment by Yea-Nay Vote. 70 - 28. Record Vote Number: 90.";

  it("goes to the states, not the President, once both chambers pass it", () => {
    expect(derive("hjres", passedHouse, senate, { title })).toMatchObject({ stage: "sent_to_states", detail: "PASSED:CONSTAMEND", date: ON });
  });

  it("is an ordinary joint resolution without that title", () => {
    expect(derive("hjres", passedHouse, senate, { title: "Making continuing appropriations for fiscal year 2026." }).stage).toBe("passed_both");
  });

  it("goes to the states after a conference report too", () => {
    const before = [...passedHouse, "Passed Senate with an amendment by Yea-Nay Vote. 70 - 28. Record Vote Number: 90.", "On agreeing to the conference report Agreed to by the Yeas and Nays: 300 - 120 (Roll no. 60)."];
    expect(derive("hjres", before, "Senate agreed to conference report by Yea-Nay Vote. 70 - 28. Record Vote Number: 95.", { title }).detail).toBe("PASSED:CONSTAMEND");
  });
});

describe("deriveBillStatus, rules", () => {
  it("starts at Introduced on the first action's date", () => {
    expect(deriveBillStatus({ billType: "hr", actions: [{ date: "2025-01-03", text: "Introduced in House" }] })).toEqual({
      stage: "introduced",
      date: "2025-01-03",
      actionIndex: 0,
      detail: "INTRODUCED",
      unmapped: [],
    });
  });

  it("handles a bill with no actions", () => {
    expect(deriveBillStatus({ billType: "s", actions: [] })).toEqual({ stage: "introduced", date: null, actionIndex: null, detail: "INTRODUCED", unmapped: [] });
  });

  it("says Became law for any bill with a laws entry, whatever the actions say", () => {
    const status = derive("hr", H_PASSED_HOUSE, "Passed Senate without amendment by Unanimous Consent.", { laws: [{ number: "119-12", type: "Public Law" }] });
    expect(status).toMatchObject({ stage: "became_law", date: ON, actionIndex: H_PASSED_HOUSE.length, detail: "ENACTED" });
  });

  it("marks a laws entry after a veto as an override", () => {
    expect(derive("hr", H_PRESENTED, "Vetoed by President.", { laws: [{ number: "119-40" }] }).detail).toBe("ENACTED:VETO_OVERRIDE");
  });

  it("leaves the stage alone for an action it can't place, and returns it", () => {
    const status = derive("hr", H_REFERRED, "Measure transmogrified by unanimous consent.");
    expect(status).toMatchObject({ stage: "referred", date: BEFORE, actionIndex: 1, unmapped: ["Measure transmogrified by unanimous consent."] });
  });

  it("returns a vote it can't decide, rather than guessing", () => {
    const status = derive("hr", H_REFERRED, "On motion to suspend the rules and pass the bill, as amended (Roll no. 300).");
    expect(status).toMatchObject({ stage: "referred", unmapped: ["On motion to suspend the rules and pass the bill, as amended (Roll no. 300)."] });
  });

  it("returns an en bloc suspension list when the bill's number isn't given", () => {
    const text = "Pursuant to section 2 of H. Res. 1020, the following bills passed under suspension of the rules: H.R. 100; H.R. 200, as amended; and H.R. 300.";
    expect(derive("hr", H_REFERRED, text).unmapped).toEqual([text]);
    expect(derive("hr", H_REFERRED, text, { number: 400 })).toMatchObject({ stage: "referred", unmapped: [] });
  });

  it("recognizes routine procedural actions without listing them", () => {
    const routine = [
      "Sponsor introductory remarks on measure. (CR H123)",
      "Mr. Smith moved to suspend the rules and pass the bill, as amended.",
      "DEBATE - The House proceeded with forty minutes of debate on H.R. 100.",
      "POSTPONED PROCEEDINGS - At the conclusion of debate on H.R. 100, the Chair put the question.",
      "Considered under suspension of the rules. (consideration: CR H456-460)",
      "Considered as privileged matter. (consideration: CR H500-510)",
      "Motion to reconsider laid on the table Agreed to without objection.",
      "Placed on the Union Calendar, Calendar No. 45.",
      "Placed on Senate Legislative Calendar under General Orders. Calendar No. 123.",
      "Received in the Senate.",
      "Message on Senate action sent to the House.",
      "Committee Consideration and Mark-up Session Held",
      "Subcommittee Hearings Held",
      "Forwarded by Subcommittee to Full Committee (Amended) by Voice Vote.",
      "Rules Committee Resolution H. Res. 123 Reported to House. Rule provides for consideration of H.R. 100.",
      "Rule H. Res. 123 passed House.",
      "On motion to recommit Failed by the Yeas and Nays: 200 - 220 (Roll no. 122).",
      "On ordering the previous question Agreed to by the Yeas and Nays: 215 - 205 (Roll no. 121).",
      "On agreeing to the Smith amendment (A001) Failed by recorded vote: 190 - 230 (Roll no. 120).",
      "H.Amdt.45 Amendment (A001) offered by Mr. Smith. (consideration: CR H700)",
      "Cloture motion on the motion to proceed to the measure presented in Senate.",
      "Motion to proceed to consideration of measure made in Senate.",
      "Measure laid before Senate by unanimous consent.",
      "Considered by Senate.",
      "Conference report H. Rept. 119-100 filed.",
      "Conferees agreed to file conference report.",
      "Senate insisted on its amendment, requested a conference.",
      "On motion that the House disagree to the Senate amendment, and request a conference Agreed to without objection.",
      "Veto message received in House.",
      "The objections of the President were read and, with the bill, referred to the Committee on Rules.",
      "Signed by Speaker.",
      "Held at the desk.",
      "Pursuant to the provisions of H. Res. 123, the amendment in the nature of a substitute recommended by the Committee on Rules is considered as adopted.",
    ];
    for (const text of routine) {
      const status = derive("hr", H_REFERRED, text);
      expect(status, text).toMatchObject({ stage: "referred", unmapped: [] });
    }
  });

  it("counts a step recorded by the House floor and Library of Congress once, citing the LoC record", () => {
    const actions: BillAction[] = [
      { date: "2025-01-03", text: "Introduced in House", code: "1000", sourceSystem: LOC },
      { date: "2025-02-03", text: "Transmogrified by the Committee of Correspondence.", sourceSystem: HOUSE_FLOOR },
      { date: "2025-02-03", text: "Transmogrified by the Committee of Correspondence.", code: "99999", sourceSystem: LOC },
      { date: "2025-03-03", text: "On passage Passed by recorded vote: 220 - 211 (Roll no. 123).", sourceSystem: HOUSE_FLOOR, recordedVotes: [houseRoll(123)] },
      { date: "2025-03-03", text: "Passed/agreed to in House: On passage Passed by recorded vote: 220 - 211 (Roll no. 123).", code: "8000", sourceSystem: LOC, recordedVotes: [houseRoll(123)] },
    ];
    expect(deriveBillStatus({ billType: "hr", actions })).toMatchObject({
      stage: "passed_one_chamber",
      actionIndex: 4,
      unmapped: ["Transmogrified by the Committee of Correspondence."],
    });
  });

  it("merges records of one roll call even when their wording differs", () => {
    const actions: BillAction[] = [
      { date: "2025-03-03", text: "Passed Senate with an amendment by Yea-Nay Vote. 51 - 49. Record Vote Number: 45.", sourceSystem: SENATE, recordedVotes: [senateRoll(45)] },
      { date: "2025-03-03", text: "Passed/agreed to in Senate: Passed Senate, amended, by roll call.", code: "17000", sourceSystem: LOC, recordedVotes: [senateRoll(45)] },
    ];
    expect(deriveBillStatus({ billType: "s", actions })).toMatchObject({ stage: "passed_one_chamber", actionIndex: 1, unmapped: [] });
  });

  it("merges records whose wording differs only by a Record citation or a colon after the LoC prefix", () => {
    const actions: BillAction[] = [
      { date: "2025-03-03", text: "Measure transmogrified by the Committee of Correspondence. (consideration: CR S1234-1240; text: CR S1235)", sourceSystem: SENATE },
      { date: "2025-03-03", text: "Measure transmogrified by the Committee of Correspondence.", code: "99999", sourceSystem: LOC },
      { date: "2025-03-04", text: "Measure retransmogrified. (CR S1300)", sourceSystem: SENATE },
      { date: "2025-03-04", text: "Passed/agreed to in Senate Measure retransmogrified.", code: "99998", sourceSystem: LOC },
    ];
    // The second step's LoC prefix places it; the Senate record's wording alone would not.
    expect(deriveBillStatus({ billType: "s", actions })).toMatchObject({
      stage: "passed_one_chamber",
      actionIndex: 3,
      unmapped: ["Measure transmogrified by the Committee of Correspondence."],
    });
  });

  it("reads a failed suspension whose motion names no object and whose LoC copy has no colon", () => {
    const text = "On motion to suspend the rules and pass Failed by the Yeas and Nays: (2/3 required): 212 - 206 (Roll no. 293).";
    expect(derive("hjres", H_REFERRED, text)).toMatchObject({ stage: "failed", detail: "PROV_KILL:SUSPENSIONFAILED", unmapped: [] });
    const loc = act("Failed of passage/not agreed to in House On motion to suspend the rules and pass Failed by the Yeas and Nays: (2/3 required): 212 - 206 (Roll no. 293)", { code: "9000", sourceSystem: LOC });
    expect(derive("hr", H_REFERRED, loc)).toMatchObject({ stage: "failed", detail: "PROV_KILL:SUSPENSIONFAILED", unmapped: [] });
  });

  it("places a step by any of its records' wording when the LoC copy's isn't recognized", () => {
    const actions: BillAction[] = [
      { date: "2025-01-03", text: "Introduced in House", code: "1000", sourceSystem: LOC },
      { date: "2025-03-03", text: "On passage Passed by recorded vote: 220 - 211 (Roll no. 123).", sourceSystem: HOUSE_FLOOR, recordedVotes: [houseRoll(123)] },
      { date: "2025-03-03", text: "House transmogrified the measure (Roll no. 123).", code: "99999", sourceSystem: LOC, recordedVotes: [houseRoll(123)] },
    ];
    expect(deriveBillStatus({ billType: "hr", actions })).toMatchObject({ stage: "passed_one_chamber", detail: "PASS_OVER:HOUSE", actionIndex: 2, unmapped: [] });
  });

  it("treats a resolution submitted in either chamber as introduced, by code or wording", () => {
    for (const [type, action] of [
      ["hres", { date: ON, text: "Submitted in House", code: "1025", sourceSystem: LOC }],
      ["hres", { date: ON, text: "Transmogrified in House", code: "1025", sourceSystem: LOC }],
      ["sres", { date: ON, text: "Submitted in the Senate." }],
      ["hr", { date: ON, text: "Introduced in House", code: "Intro-H", sourceSystem: LOC }],
    ] as const) {
      expect(deriveBillStatus({ billType: type, actions: [action] }), action.text).toMatchObject({ stage: "introduced", unmapped: [] });
    }
  });

  it("doesn't read a passed motion to table as the measure passing", () => {
    const action = act("On motion to table the measure Agreed to by the Yeas and Nays: 250 - 170 (Roll no. 80).", { recordedVotes: [houseRoll(80)] });
    expect(derive("hres", H_INTRO, action, { rollCallResults: { "h-119-1-80": true } })).toMatchObject({ stage: "failed", detail: "FAIL:ORIGINATING:HOUSE" });
  });

  it("keeps records naming different committees as two steps, and merges one naming none", () => {
    const COMMITTEE = { code: 1, name: "House committee actions" };
    const actions: BillAction[] = [
      { date: "2025-01-03", text: "Introduced in House", code: "1000", sourceSystem: LOC },
      // Two committees' records of the same words on one day; LoC's copy names the first.
      { date: "2025-03-03", text: "Measure transmogrified by the committee.", sourceSystem: COMMITTEE, committees: ["hszz00"] },
      { date: "2025-03-03", text: "Measure transmogrified by the committee.", sourceSystem: HOUSE_FLOOR, committees: ["hszy00"] },
      { date: "2025-03-03", text: "Measure transmogrified by the committee.", code: "99999", sourceSystem: LOC, committees: ["hszy00"] },
      // A Library of Congress copy naming no committee joins the record that does.
      { date: "2025-03-04", text: "Reported by the Committee on Correspondence. H. Rept. 119-1.", sourceSystem: HOUSE_FLOOR, committees: ["hszz00"] },
      { date: "2025-03-04", text: "Reported by the Committee on Correspondence. H. Rept. 119-1.", code: "5000", sourceSystem: LOC },
    ];
    expect(deriveBillStatus({ billType: "hr", actions })).toMatchObject({
      stage: "reported",
      actionIndex: 5,
      // Two steps unmapped: hszz00's, and hszy00's House floor and LoC records as one.
      unmapped: ["Measure transmogrified by the committee.", "Measure transmogrified by the committee."],
    });
    // Without committees, the three records would be read as one step.
    const bare = actions.map(({ committees: _, ...a }) => a);
    expect(deriveBillStatus({ billType: "hr", actions: bare }).unmapped).toHaveLength(1);
  });

  it("keeps two records from one source system as two steps", () => {
    const actions: BillAction[] = [
      { date: "2025-03-03", text: "Measure transmogrified.", sourceSystem: HOUSE_FLOOR },
      { date: "2025-03-03", text: "Measure transmogrified.", sourceSystem: HOUSE_FLOOR },
    ];
    expect(deriveBillStatus({ billType: "hr", actions }).unmapped).toHaveLength(2);
  });

  it("needs both chambers' agreement to a conference report, however often one chamber records it", () => {
    const status = derive("hr", [...H_SENATE_AMENDED, "On agreeing to the conference report Agreed to by the Yeas and Nays: 300 - 120 (Roll no. 250)."], "On agreeing to the conference report Agreed to by voice vote.");
    expect(status.detail).toBe("CONFERENCE:PASSED:HOUSE");
  });

  it("puts actions that aren't oldest first in date order, keeping the given order within a day, and points into the input", () => {
    const actions: BillAction[] = [
      { date: "2025-01-01", text: "Introduced in House" },
      { date: "2025-03-05", text: "On passage Passed by recorded vote: 220 - 211 (Roll no. 123)." },
      { date: "2025-03-01", text: "Referred to the House Committee on the Judiciary." },
      { date: "2025-03-05", text: "Motion to reconsider laid on the table Agreed to without objection." },
    ];
    const status = deriveBillStatus({ billType: "hr", actions });
    expect(status).toMatchObject({ stage: "passed_one_chamber", detail: "PASS_OVER:HOUSE", date: "2025-03-05", unmapped: [] });
    // Index 1 in the input, not in date order (where it would be 2).
    expect(status.actionIndex).toBe(1);
    // The same answer as the actions given in order.
    const inOrder = deriveBillStatus({ billType: "hr", actions: [actions[0]!, actions[2]!, actions[1]!, actions[3]!] });
    expect({ ...status, actionIndex: null }).toEqual({ ...inOrder, actionIndex: null });
  });

  it("keeps the given order within a day when it sorts", () => {
    // Both on one day, after an older action: passage, then the Senate's (later in the given order).
    const actions: BillAction[] = [
      { date: "2025-03-05", text: "On passage Passed by recorded vote: 220 - 211 (Roll no. 123)." },
      { date: "2025-03-05", text: "Passed Senate without amendment by Unanimous Consent." },
      { date: "2025-01-01", text: "Introduced in House" },
    ];
    const status = deriveBillStatus({ billType: "hr", actions });
    expect(status).toMatchObject({ stage: "passed_both", actionIndex: 1 });
  });

  it("names ten stages plus two resolution end stages", () => {
    expect(Object.keys(BILL_STAGES)).toHaveLength(12);
    expect(BILL_STAGES.became_law).toBe("Became law");
  });
});

describe("actionsFromCongressGov", () => {
  it("turns the API's newest-first items into oldest-first actions", () => {
    const actions = actionsFromCongressGov([
      {
        actionDate: "2025-03-03",
        text: "On passage Passed by recorded vote: 220 - 211 (Roll no. 123).",
        actionCode: "H37100",
        type: "Floor",
        sourceSystem: HOUSE_FLOOR,
        recordedVotes: [{ chamber: "House", congress: 119, sessionNumber: 1, rollNumber: 123 }],
      },
      { actionDate: "2025-01-03", text: "Introduced in House", actionCode: "1000", type: "IntroReferral", sourceSystem: LOC },
    ]);
    expect(actions).toEqual([
      { date: "2025-01-03", text: "Introduced in House", code: "1000", sourceSystem: LOC, recordedVotes: [] },
      { date: "2025-03-03", text: "On passage Passed by recorded vote: 220 - 211 (Roll no. 123).", code: "H37100", sourceSystem: HOUSE_FLOOR, recordedVotes: [houseRoll(123)] },
    ]);
  });

  it("reads the committees an action names, lower case and once each, and leaves them out when there are none", () => {
    const actions = actionsFromCongressGov([
      { actionDate: "2025-02-01", text: "Referred to the Subcommittee on Widgets.", sourceSystem: { code: 1, name: "House committee actions" }, committees: [{ systemCode: "HSZZ14" }, { systemCode: "hszz00" }, { systemCode: "hszz14" }] },
      { actionDate: "2025-01-06", text: "Introduced in House", actionCode: "1000", sourceSystem: LOC, committees: [] },
    ]);
    expect(actions.map((a) => a.committees)).toEqual([undefined, ["hszz00", "hszz14"]]);
    expect("committees" in actions[0]!).toBe(false);
  });

  it("fills in a source system's code from its name, as Congress.gov leaves it out for the Senate", () => {
    const actions = actionsFromCongressGov([
      { actionDate: "2025-01-20", text: "Passed Senate without amendment by Voice Vote. (consideration: CR S100)", sourceSystem: { name: "Senate" } },
      { actionDate: "2025-01-20", text: "Passed/agreed to in Senate: Passed Senate without amendment by Voice Vote.", actionCode: "17000", sourceSystem: { code: 9, name: "Library of Congress" } },
      { actionDate: "2025-01-06", text: "Introduced in Senate", sourceSystem: { name: "Someplace new" } },
    ]);
    expect(actions.map((a) => a.sourceSystem)).toEqual([null, LOC, SENATE]);
    // With the code in, the two records are one step and the LoC copy is cited.
    expect(deriveBillStatus({ billType: "s", actions })).toMatchObject({ stage: "passed_one_chamber", actionIndex: 1, unmapped: [] });
  });
});

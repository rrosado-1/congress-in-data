import { describe, expect, it } from "vitest";
import { statusFromRows } from "../../../packages/sync/src/bills/derive";
import { BILL_STAGES as SYNC_STAGES } from "../../../packages/sync/src/bills/status";
import {
  affiliationLabel,
  affiliationOn,
  BILL_STAGES,
  billListState,
  billPath,
  billsHref,
  buildTimeline,
  canonicalActionText,
  congressGovBillUrl,
  countText,
  groupCommittees,
  isUnfiltered,
  NO_FILTERS,
  parseBillId,
  parseBillRoute,
  parseBillSearch,
  partyLetter,
  passageFromActions,
  passedIn,
  pgArrayOf,
  rollCallName,
  shortTitle,
  splitCosponsors,
  splitSummary,
  stageLabel,
  stageText,
  stageTrack,
  subjectHref,
  summaryBlocks,
  topicGroups,
  type ActionRow,
  type CommitteeActivityRow,
  type CosponsorRow,
  type MemberRecord,
} from "../lib/bill-view";
import { billLabel, billUrl, dayDate, mediumDate } from "../lib/format";
import { ACTION_PAGE_SIZE, billActions, schemaNotReady } from "../lib/bills";
import real from "./fixtures/bills-real.json";

/**
 * Real bills, as the sync stores them: Congress.gov's saved responses (packages/sync/test/fixtures/
 * congress-gov/bills/real) run through the sync's own parser and status derivation.
 */
type RealBill = { title: string; actions: ActionRow[]; status: { stage: string; date: string; seq: number; detail: string }; committees?: CommitteeActivityRow[] };
const bills = real as unknown as Record<string, RealBill>;
const s5 = bills["119-s-5"]!;
const hjres1 = bills["119-hjres-1"]!;
const hr8552 = bills["119-hr-8552"]!;

describe("bill stages", () => {
  it("has the same stored keys as the sync's BILL_STAGES", () => {
    expect(Object.keys(BILL_STAGES).sort()).toEqual(Object.keys(SYNC_STAGES).sort());
  });

  it("labels each stage, and says so when a bill has none yet", () => {
    expect(stageLabel("became_law")).toBe("Became law");
    expect(stageLabel("passed_both")).toBe("Passed both chambers");
    expect(stageLabel(null)).toBe("Stage not worked out yet");
    expect(stageLabel("something_new")).toBe("Stage not worked out yet");
  });

  it("names the chamber a bill passed when the status code says", () => {
    expect(stageText("passed_one_chamber", "PASS_OVER:HOUSE")).toBe("Passed the House");
    expect(stageText("passed_one_chamber", "PASS_OVER:SENATE")).toBe("Passed the Senate");
    expect(stageText("passed_one_chamber", null)).toBe("Passed one chamber");
    expect(stageText("became_law", "ENACTED:SIGNED")).toBe("Became law");
  });
});

describe("the stage tracker", () => {
  const states = (steps: ReturnType<typeof stageTrack>) => steps.map((s) => `${s.stage}:${s.state}`);

  it("follows a bill to law", () => {
    expect(states(stageTrack("s", "became_law", "Laken Riley Act", "ENACTED:SIGNED"))).toEqual([
      "introduced:done",
      "passed_one_chamber:done",
      "passed_both:done",
      "presented:done",
      "became_law:current",
    ]);
    expect(states(stageTrack("hr", "passed_one_chamber"))).toEqual([
      "introduced:done",
      "passed_one_chamber:current",
      "passed_both:todo",
      "presented:todo",
      "became_law:todo",
    ]);
  });

  it("shows committee steps only while a bill is at one", () => {
    expect(states(stageTrack("hres", "referred"))).toEqual(["introduced:done", "referred:current", "agreed_to:todo"]);
    expect(states(stageTrack("hr", "reported")).slice(0, 3)).toEqual(["introduced:done", "reported:current", "passed_one_chamber:todo"]);
  });

  it("uses each type's own path", () => {
    expect(states(stageTrack("sres", "agreed_to"))).toEqual(["introduced:done", "agreed_to:current"]);
    expect(states(stageTrack("hconres", "passed_one_chamber"))).toEqual(["introduced:done", "passed_one_chamber:current", "agreed_to:todo"]);
    expect(stageTrack("hjres", "introduced", hjres1.title).map((s) => s.stage)).toEqual(["introduced", "passed_one_chamber", "passed_both", "sent_to_states"]);
    expect(stageTrack("hjres", "introduced", "Making continuing appropriations").map((s) => s.stage).at(-1)).toBe("became_law");
    expect(states(stageTrack("sjres", "sent_to_states")).at(-1)).toBe("sent_to_states:current");
  });

  it("ends early for failed and vetoed bills", () => {
    const hjresPassage = passageFromActions(hjres1.actions, hjres1.status.seq);
    expect(hjresPassage).toEqual({ house: false, senate: false });
    expect(states(stageTrack("hjres", hjres1.status.stage, hjres1.title, hjres1.status.detail, hjresPassage))).toEqual(["introduced:done", "failed:current"]);
    // Without the actions (the list), only what the detail proves.
    expect(states(stageTrack("hjres", hjres1.status.stage, hjres1.title, hjres1.status.detail))).toEqual(["failed:current"]);
    expect(states(stageTrack("s", "failed", null, "FAIL:SECOND:HOUSE"))).toEqual(["introduced:done", "passed_one_chamber:done", "failed:current"]);
    expect(stageTrack("s", "failed", null, "FAIL:SECOND:HOUSE")[1]!.label).toBe("Passed the Senate");
    expect(states(stageTrack("hr", "vetoed", null, "VETOED:POCKET")).slice(-2)).toEqual(["presented:done", "vetoed:current"]);
    expect(states(stageTrack("hr", "veto_overridden")).slice(-3)).toEqual(["vetoed:done", "veto_overridden:current", "became_law:todo"]);
    expect(states(stageTrack("hr", "became_law", null, "ENACTED:VETO_OVERRIDE")).slice(-3)).toEqual(["vetoed:done", "veto_overridden:done", "became_law:current"]);
  });

  it("marks only Introduced for a bill whose stage isn't derived yet", () => {
    expect(states(stageTrack("hr", null))).toEqual(["introduced:done", "passed_one_chamber:unknown", "passed_both:unknown", "presented:unknown", "became_law:unknown"]);
    expect(stageTrack("hr", null).some((s) => s.state === "todo")).toBe(false);
  });
});

describe("what a failed bill passed first", () => {
  // Stored rows as the sync writes them, with the stage, detail and status_seq its own status code
  // derives from them (packages/sync/src/bills/derive.ts), for S. 77, a made-up Senate bill.
  const row = (seq: number, action_date: string, source_system: number, text: string, action_code: string | null = null, vote_ids: string[] | null = null) => ({
    seq,
    action_date,
    source_system,
    text,
    action_code,
    vote_ids,
    committee_codes: null,
  });
  const senatePassed = [
    row(0, "2025-02-03", 9, "Introduced in Senate", "10000"),
    row(1, "2025-02-03", 0, "Read twice and referred to the Committee on the Judiciary."),
    row(2, "2025-03-04", 0, "Passed Senate without amendment by Unanimous Consent."),
    row(3, "2025-03-04", 9, "Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.", "17000"),
    row(4, "2025-03-05", 2, "Received in the House."),
  ];
  const states = (steps: ReturnType<typeof stageTrack>) => steps.map((s) => `${s.stage}:${s.state}`);
  const derive = (rows: ReturnType<typeof row>[]) => statusFromRows({ id: "119-s-77", billType: "s", number: 77, title: "A bill", laws: [] }, rows);
  const track = (rows: ReturnType<typeof row>[], votes: Parameters<typeof passageFromActions>[2] = []) => {
    const st = derive(rows);
    return stageTrack("s", st.stage, "A bill", st.detail, passageFromActions(rows, st.seq, votes));
  };

  it("shows the Senate's passage when the House then fails the bill under suspension", () => {
    const rows = [
      ...senatePassed,
      row(5, "2025-04-01", 2, "Mr. Smith moved to suspend the rules and pass the bill."),
      row(6, "2025-04-01", 2, "On motion to suspend the rules and pass the bill Failed by the Yeas and Nays: (2/3 required): 200 - 210 (Roll no. 50).", "H37300", ["h-119-1-50"]),
      row(7, "2025-04-01", 9, "Failed of passage/not agreed to in House: On motion to suspend the rules and pass the bill Failed by the Yeas and Nays: (2/3 required): 200 - 210 (Roll no. 50).", "9000", ["h-119-1-50"]),
    ];
    // The sync's detail can't say which chamber failed it.
    expect(derive(rows)).toMatchObject({ stage: "failed", detail: "PROV_KILL:SUSPENSIONFAILED", seq: 7 });
    const t = track(rows);
    expect(states(t)).toEqual(["introduced:done", "passed_one_chamber:done", "failed:current"]);
    expect(t[1]!.label).toBe("Passed the Senate");
    // On the list, where the actions aren't read, nothing beyond the failure is claimed.
    const st = derive(rows);
    expect(states(stageTrack("s", st.stage, "A bill", st.detail))).toEqual(["failed:current"]);
  });

  it("shows the Senate's passage when a later step overwrote FAIL:SECOND", () => {
    const rows = [
      ...senatePassed,
      row(5, "2025-04-01", 2, "On passage Failed by the Yeas and Nays: 200 - 210 (Roll no. 51).", "H38310", ["h-119-1-51"]),
      row(6, "2025-04-01", 9, "Failed of passage/not agreed to in House: On passage Failed by the Yeas and Nays: 200 - 210 (Roll no. 51).", "9000", ["h-119-1-51"]),
      row(7, "2025-05-01", 0, "Cloture on the motion to proceed to the measure not invoked in Senate by Yea-Nay Vote. 40 - 55. Record Vote Number: 12.", null, ["s-119-1-12"]),
    ];
    expect(derive(rows)).toMatchObject({ stage: "failed", detail: "PROV_KILL:CLOTUREFAILED", seq: 6 });
    const t = track(rows);
    expect(states(t)).toEqual(["introduced:done", "passed_one_chamber:done", "failed:current"]);
    expect(t[1]!.label).toBe("Passed the Senate");
  });

  it("reads passage from a cited roll call when no record's wording says so", () => {
    const rows = [
      row(0, "2025-02-03", 2, "Introduced in House"),
      row(1, "2025-03-04", 2, "Considered as unfinished business.", null, ["h-119-1-40"]),
      row(2, "2025-04-01", 0, "Failed of passage in Senate by Yea-Nay Vote. 45 - 52. Record Vote Number: 20.", null, ["s-119-1-20"]),
    ];
    const vote = (id: string, chamber: string, question: string, result: string) => ({ id, chamber, question, result });
    expect(passageFromActions(rows, 2, [vote("h-119-1-40", "house", "On Passage", "Passed"), vote("s-119-1-20", "senate", "On Passage of the Bill", "Bill Defeated")])).toEqual({
      house: true,
      senate: false,
    });
    // A roll call the actions don't cite up to the stage doesn't count.
    expect(passageFromActions(rows, 0, [vote("h-119-1-40", "house", "On Passage", "Passed")])).toEqual({ house: false, senate: false });
  });

  it("reads passage from each chamber's wording, not from a failure's later clause", () => {
    const a = (source_system: number, text: string, action_code: string | null = null) => ({ seq: 0, action_date: "2025-01-01", source_system, text, action_code, vote_ids: null });
    expect(passedIn(a(2, "On passage Passed by the Yeas and Nays: 263 - 156 (Roll no. 23)."))).toBe("house");
    expect(passedIn(a(2, "On motion to suspend the rules and pass the bill, as amended Agreed to by voice vote."))).toBe("house");
    expect(passedIn(a(2, "On motion to suspend the rules and pass the bill Failed by the Yeas and Nays: (2/3 required): 200 - 210 (Roll no. 50). Motion to reconsider laid on the table Agreed to without objection."))).toBe(null);
    expect(passedIn(a(0, "Passed Senate with an amendment by Yea-Nay Vote. 64 - 35. Record Vote Number: 7."))).toBe("senate");
    expect(passedIn(a(0, "Cloture on the motion to proceed to the measure invoked in Senate by Yea-Nay Vote. 84 - 9. Record Vote Number: 5."))).toBe(null);
    expect(passedIn(a(9, "Passed/agreed to in House: On passage Passed by the Yeas and Nays: 263 - 156 (Roll no. 23).", "8000"))).toBe("house");
    expect(passedIn(a(9, "Failed of passage/not agreed to in House: On passage Failed.", "9000"))).toBe(null);
  });

  it("finds both passages of a real law", () => {
    expect(passageFromActions(s5.actions, s5.status.seq)).toEqual({ house: true, senate: true });
  });
});

describe("the action timeline", () => {
  it("shows a real law's actions oldest first, each step once", () => {
    const t = buildTimeline(s5.actions, s5.status.seq);
    // 39 stored actions: the Senate and House passages, the presentment, the signing and the law
    // are each recorded twice.
    expect(t).toHaveLength(34);
    expect(t[0]).toMatchObject({ date: "2025-01-06", text: "Introduced in Senate", chamber: null });
    expect(t.map((e) => e.date)).toEqual([...t.map((e) => e.date)].sort());
    const senate = t.find((e) => e.voteIds.includes("s-119-1-7"))!;
    expect(senate.seqs).toEqual([17, 18]);
    expect(senate.chamber).toBe("senate");
    expect(senate.text).toMatch(/^Passed Senate with an amendment by Yea-Nay Vote\. 64 - 35/);
    const house = t.find((e) => e.voteIds.includes("h-119-1-23"))!;
    expect(house.seqs).toEqual([30, 31]);
    expect(house.text).toMatch(/^On passage Passed by the Yeas and Nays: 263 - 156 \(Roll no\. 23\)/);
    expect(t.filter((e) => e.text === "Became Public Law No: 119-1.")).toHaveLength(1);
  });

  it("marks the step that set the stage", () => {
    const t = buildTimeline(s5.actions, s5.status.seq);
    const set = t.filter((e) => e.setsStage);
    expect(set).toHaveLength(1);
    expect(set[0]).toMatchObject({ date: "2025-01-29", text: "Signed by President." });
    expect(set[0]!.seqs).toContain(s5.status.seq);
    expect(buildTimeline(s5.actions, null).some((e) => e.setsStage)).toBe(false);
  });

  it("merges a failed vote's two records by its roll call", () => {
    const t = buildTimeline(hjres1.actions, hjres1.status.seq);
    expect(t).toHaveLength(12);
    const failed = t.at(-1)!;
    expect(failed.setsStage).toBe(true);
    expect(failed.chamber).toBe("house");
    expect(failed.voteIds).toEqual(["h-119-2-293"]);
    expect(failed.text).toMatch(/^On motion to suspend the rules and pass Failed/);
  });

  it("handles a bill with no actions", () => {
    expect(buildTimeline([], null)).toEqual([]);
  });

  it("keeps records naming different committees apart, as the sync's status does", () => {
    const row = (seq: number, source_system: number, committee_codes: string[] | null) => ({
      seq,
      action_date: "2025-03-04",
      source_system,
      text: "Committee Consideration and Mark-up Session Held",
      vote_ids: null,
      committee_codes,
    });
    // Two committees, one day, the same words: two entries.
    expect(buildTimeline([row(1, 1, ["hsju00"]), row(2, 1, ["hsif00"])], null)).toHaveLength(2);
    // A House committee record and a Library of Congress copy naming the same committee: one.
    expect(buildTimeline([row(1, 1, ["hsju00"]), row(2, 9, ["hsju00"])], null)).toHaveLength(1);
    // A copy naming none joins the record that names one.
    expect(buildTimeline([row(1, 1, ["hsju00"]), row(2, 9, null)], null).map((e) => e.seqs)).toEqual([[1, 2]]);
    // Two records naming no committee read as one entry.
    expect(buildTimeline([row(1, 1, null), row(2, 2, null)], null)).toHaveLength(1);
  });

  it("reads every real bill's actions without losing one", () => {
    for (const bill of Object.values(bills)) {
      const t = buildTimeline(bill.actions, bill.status.seq);
      expect(t.flatMap((e) => e.seqs).sort((a, b) => a - b)).toEqual(bill.actions.map((a) => a.seq).sort((a, b) => a - b));
      expect(t.filter((e) => e.setsStage)).toHaveLength(1);
    }
  });

  it("compares wording without the prefixes and citations one source adds", () => {
    expect(canonicalActionText("Passed/agreed to in House: On passage Passed (Roll no. 23). (text: CR H277-278")).toBe(
      canonicalActionText("On passage Passed (Roll no. 23). (text: CR H277-278)"),
    );
    expect(canonicalActionText("Cloture invoked. (CR S240)")).toBe("cloture invoked");
    expect(rollCallName("h-119-1-23")).toBe("House roll call 23");
    expect(rollCallName("s-119-2-401")).toBe("Senate roll call 401");
  });
});

describe("party on a date", () => {
  const member = (over: Partial<MemberRecord>): MemberRecord => ({ bioguide_id: "X000001", first_name: "Pat", last_name: "Doe", ...over });
  const term = (party: string, caucus: string | null, start: string, end: string | null, state = "VT") => ({ chamber: "senate", state, party, caucus, start_date: start, end_date: end });

  it("counts an independent with the party they caucus with, marked I*", () => {
    const sanders = member({ terms: [term("Independent", "Democrat", "2025-01-03", "2031-01-03")], party_periods: [{ start_date: "2025-01-03", end_date: "2031-01-03", party: "Independent", caucus: "Democrat" }] });
    const a = affiliationOn(sanders, "2025-03-01");
    expect(a).toEqual({ party: "I", caucus: "D", state: "VT" });
    expect(affiliationLabel(a)).toBe("I*-VT");
  });

  it("uses the party a member had on the day, across a mid-term switch", () => {
    const switcher = member({
      terms: [term("Independent", null, "2023-01-03", "2029-01-03", "AZ")],
      party_periods: [
        { start_date: "2023-01-03", end_date: "2024-12-08", party: "Democrat", caucus: null },
        { start_date: "2024-12-09", end_date: "2029-01-03", party: "Independent", caucus: null },
      ],
    });
    expect(affiliationLabel(affiliationOn(switcher, "2024-06-01"))).toBe("D-AZ");
    expect(affiliationLabel(affiliationOn(switcher, "2025-02-01"))).toBe("I-AZ");
  });

  it("falls back to the term, then the latest record, and says when there's none (a stub)", () => {
    expect(affiliationLabel(affiliationOn(member({ terms: [term("Republican", null, "2025-01-03", null, "AL")] }), "2025-01-06"))).toBe("R-AL");
    expect(affiliationLabel(affiliationOn(member({ terms: [term("Republican", null, "2025-01-03", null, "AL")] }), null))).toBe("R-AL");
    expect(affiliationLabel(affiliationOn(member({ terms: [term("Democrat", null, "2025-01-03", "2027-01-03", "NY")] }), "2027-02-01"))).toBe("D-NY");
    expect(affiliationOn(member({ is_stub: true, terms: [], party_periods: [] }), "2025-01-06")).toBeNull();
    expect(affiliationLabel(null)).toBe("party not on record");
    expect(partyLetter("Democrat")).toBe("D");
    expect(partyLetter("Libertarian")).toBe("L");
    expect(partyLetter("R")).toBe("R");
  });
});

describe("cosponsors", () => {
  const m = (id: string, last: string, party: string, caucus: string | null = null): MemberRecord => ({
    bioguide_id: id,
    first_name: "A",
    last_name: last,
    terms: [{ chamber: "house", state: "OH", party, caucus, start_date: "2025-01-03", end_date: "2027-01-03" }],
  });
  const row = (id: string, member: MemberRecord | null, over: Partial<CosponsorRow> = {}): CosponsorRow => ({
    bioguide_id: id,
    sponsorship_date: "2025-02-01",
    is_original: false,
    withdrawn_date: null,
    member,
    ...over,
  });

  it("lists withdrawn cosponsors apart and counts the rest by party", () => {
    const split = splitCosponsors([
      row("R1", m("R1", "Zed", "Republican"), { sponsorship_date: "2025-03-01" }),
      row("R2", m("R2", "Able", "Republican"), { is_original: true, sponsorship_date: "2025-01-06" }),
      row("D1", m("D1", "Baker", "Democrat"), { sponsorship_date: "2025-02-01" }),
      row("I1", m("I1", "King", "Independent", "Democrat"), { sponsorship_date: "2025-02-01" }),
      row("W1", m("W1", "Gone", "Democrat"), { withdrawn_date: "2025-04-01" }),
      row("S1", { bioguide_id: "S1", first_name: "New", last_name: "Member", is_stub: true, terms: [], party_periods: [] }),
    ]);
    expect(split.current.map((c) => c.bioguide_id)).toEqual(["R2", "D1", "I1", "S1", "R1"]);
    expect(split.withdrawn.map((c) => c.bioguide_id)).toEqual(["W1"]);
    expect(split.groups).toEqual([
      { caucus: "D", n: 2, independents: 1 },
      { caucus: "R", n: 2, independents: 0 },
      { caucus: "?", n: 1, independents: 0 },
    ]);
    expect(countText(split.groups)).toBe("Democrats* 2 · Republicans 2 · Party not on record 1");
    expect(split.current.find((c) => c.bioguide_id === "I1")!.affiliation).toEqual({ party: "I", caucus: "D", state: "OH" });
  });

  it("handles a bill with none", () => {
    expect(splitCosponsors([])).toEqual({ current: [], withdrawn: [], groups: [] });
  });
});

describe("committees", () => {
  it("groups a real bill's committee activity, subcommittee under its committee", () => {
    const groups = groupCommittees(hr8552.committees!, new Map([["hsvr00", "Veterans' Affairs Committee"]]));
    expect(groups.map((g) => [g.code, g.name, g.parent])).toEqual([
      ["hsvr00", "Veterans' Affairs Committee", null],
      ["hsvr09", null, "hsvr00"],
    ]);
    expect(groups[0]!.activities).toEqual([{ activity: "Referred to", date: "2026-04-28" }]);
    expect(groups[1]!.activities.map((a) => a.activity)).toEqual(["Referred to", "Hearings by (subcommittee)", "Markup by", "Reported by"]);
  });
});

describe("bill IDs and addresses", () => {
  it("builds the Congress.gov link from congress, type and number", () => {
    // Congress.gov's own legislationUrl for S. 5 (the saved real response).
    expect(congressGovBillUrl(119, "s", 5)).toBe("https://www.congress.gov/bill/119th-congress/senate-bill/5");
    expect(congressGovBillUrl(119, "hr", 8552)).toBe("https://www.congress.gov/bill/119th-congress/house-bill/8552");
    expect(congressGovBillUrl(119, "hjres", 1)).toBe("https://www.congress.gov/bill/119th-congress/house-joint-resolution/1");
    expect(congressGovBillUrl(120, "sconres", 3)).toBe("https://www.congress.gov/bill/120th-congress/senate-concurrent-resolution/3");
    expect(congressGovBillUrl(121, "hres", 9)).toBe("https://www.congress.gov/bill/121st-congress/house-resolution/9");
    expect(billUrl("119-sres-12")).toBe("https://www.congress.gov/bill/119th-congress/senate-resolution/12");
    expect(billUrl("119-treatydoc-1")).toBeNull();
  });

  it("labels and links bills", () => {
    expect(billLabel("119-hr-30")).toBe("H.R. 30");
    expect(billLabel("119-hconres-14")).toBe("H.Con.Res. 14");
    expect(billLabel("119-sjres-7")).toBe("S.J.Res. 7");
    expect(parseBillId("119-hjres-1")).toEqual({ congress: 119, type: "hjres", number: 1 });
    expect(parseBillId("119-xx-1")).toBeNull();
    expect(billPath("119-s-5")).toBe("/bills/119/s/5");
    expect(billPath("nonsense")).toBeNull();
  });

  it("reads bill page addresses, and spots ones to redirect", () => {
    expect(parseBillRoute("119", "hr", "30")).toEqual({ id: "119-hr-30", congress: 119, type: "hr", number: 30, canonical: true });
    expect(parseBillRoute("119", "HR", "030")).toMatchObject({ id: "119-hr-30", canonical: false });
    expect(parseBillRoute("119", "h.j.res", "1")).toMatchObject({ id: "119-hjres-1", canonical: false });
    expect(parseBillRoute("119", "hb", "30")).toBeNull();
    expect(parseBillRoute("119", "hr", "0")).toBeNull();
    expect(parseBillRoute("1190", "hr", "30")).toBeNull();
    expect(parseBillRoute("119", "hr", "30a")).toBeNull();
  });
});

describe("the bills list", () => {
  it("reads a bill number or title words from the search box", () => {
    expect(parseBillSearch("H.R. 30")).toEqual({ kind: "number", type: "hr", number: 30 });
    expect(parseBillSearch("hr30")).toEqual({ kind: "number", type: "hr", number: 30 });
    expect(parseBillSearch("S.J.Res. 12")).toEqual({ kind: "number", type: "sjres", number: 12 });
    expect(parseBillSearch("h con res 4")).toEqual({ kind: "number", type: "hconres", number: 4 });
    expect(parseBillSearch(" 8552 ")).toEqual({ kind: "number", type: null, number: 8552 });
    expect(parseBillSearch("Laken Riley")).toEqual({ kind: "title", words: ["Laken", "Riley"] });
    expect(parseBillSearch("Section 230")).toEqual({ kind: "title", words: ["Section", "230"] });
    expect(parseBillSearch("100% clean_energy*")).toEqual({ kind: "title", words: ["100", "clean", "energy"] });
    expect(parseBillSearch("a b c d e f g h")).toEqual({ kind: "title", words: ["a", "b", "c", "d", "e", "f"] });
    expect(parseBillSearch("  ")).toBeNull();
    expect(parseBillSearch("%%")).toBeNull();
    expect(parseBillSearch(["hr 1"])).toBeNull();
  });

  it("reads filters from the address and writes them back, leaving defaults out", () => {
    const s = billListState({ type: "hjres", stage: "became_law", chamber: "senate", q: " border  security ", page: "3", policy: "Health" }, 119);
    expect(s).toEqual({ congress: 119, type: "hjres", stage: "became_law", chamber: "senate", policy: "Health", subject: "", q: "border security", page: 3 });
    expect(billsHref(s, { page: 4 }, 119)).toBe("/bills?type=hjres&stage=became_law&chamber=senate&policy=Health&q=border+security&page=4");
    expect(billsHref(s, { stage: "all" }, 119)).toBe("/bills?type=hjres&chamber=senate&policy=Health&q=border+security");
    expect(billsHref(s, { type: "all", stage: "all", chamber: "all", policy: "", q: "" }, 119)).toBe("/bills");
    expect(billsHref(billListState({}, 119), { congress: 119 }, 120)).toBe("/bills?congress=119");
    expect(isUnfiltered(billListState({ page: "2" }, 119))).toBe(true);
    // Nothing searchable left: no search, so no "match" count.
    expect(billListState({ q: " * %% " }, 119).q).toBe("");
    expect(isUnfiltered(billListState({ q: "*" }, 119))).toBe(true);
    expect(isUnfiltered(s)).toBe(false);
  });

  it("filters by a topic, which Clear removes with the rest", () => {
    const s = billListState({ subject: "  Higher   education ", stage: "reported" }, 119);
    expect(s.subject).toBe("Higher education");
    expect(isUnfiltered(s)).toBe(false);
    expect(billsHref(s, { page: 2 }, 119)).toBe("/bills?stage=reported&subject=Higher+education&page=2");
    expect(billsHref(s, { subject: "" }, 119)).toBe("/bills?stage=reported");
    expect(billsHref(s, NO_FILTERS, 119)).toBe("/bills");
    expect(billListState({ subject: "x".repeat(121) }, 119).subject).toBe("");
    expect(subjectHref("Wages & earnings", 119, 119)).toBe("/bills?subject=Wages+%26+earnings");
    expect(subjectHref("Taxation", 119, 120)).toBe("/bills?congress=119&subject=Taxation");
  });

  it("quotes a topic for the contains filter, so a comma or quote stays inside it", () => {
    expect(pgArrayOf("Taxation")).toBe('{"Taxation"}');
    expect(pgArrayOf("Afghanistan, Iraq")).toBe('{"Afghanistan, Iraq"}');
    expect(pgArrayOf('Say "no"\\')).toBe('{"Say \\"no\\"\\\\"}');
  });

  it("ignores filters it doesn't know", () => {
    expect(billListState({ type: "bill", stage: "done", chamber: "joint", page: "-2", q: ["x"] }, 119)).toEqual({
      congress: 119, type: "all", stage: "all", chamber: "all", policy: "", subject: "", q: "", page: 1,
    });
    expect(billListState({ page: "99999" }, 119).page).toBe(1000);
  });

  it("shortens long titles at a word", () => {
    expect(shortTitle("Laken Riley Act")).toBe("Laken Riley Act");
    expect(shortTitle("To amend title 38, United States Code, to improve benefits", 30)).toBe("To amend title 38, United…");
    expect(shortTitle(null)).toBe("");
  });

  it("treats a missing column or table as bills not set up yet, and nothing else", () => {
    expect(schemaNotReady({ code: "42703" })).toBe(true);
    expect(schemaNotReady({ code: "PGRST200" })).toBe(true);
    expect(schemaNotReady({ code: "PGRST103" })).toBe(false);
    expect(schemaNotReady(null)).toBe(false);
  });
});

describe("dates", () => {
  it("shows a calendar date as written, whatever the time zone", () => {
    expect(dayDate("2025-01-29")).toBe("Jan 29, 2025");
    expect(dayDate("2025-01-01", false)).toBe("Jan 1");
    expect(dayDate("not a date")).toBe("not a date");
  });
  it("shows a vote's time as its Eastern day", () => {
    expect(mediumDate("2025-01-01T03:30:00Z")).toBe("Dec 31, 2024");
    expect(mediumDate("2025-01-22T22:04:55Z")).toBe("Jan 22, 2025");
  });
});

describe("reading a bill's actions", () => {
  // Stands in for supabase-js: answers range(from, to) from `total` rows, as the API would, cut at
  // ACTION_PAGE_SIZE rows a request.
  const fakeDb = (total: number, ranges: [number, number][]) =>
    ({
      from: () => {
        const q = {
          select: () => q,
          eq: () => q,
          order: () => q,
          range: async (from: number, to: number) => {
            ranges.push([from, to]);
            const n = Math.max(0, Math.min(to, total - 1, from + ACTION_PAGE_SIZE - 1) - from + 1);
            return { data: Array.from({ length: n }, (_, i) => ({ seq: from + i })), error: null };
          },
        };
        return q;
      },
    }) as unknown as Parameters<typeof billActions>[0];

  it("reads past the API's 1,000-row cut, a page at a time", async () => {
    const ranges: [number, number][] = [];
    const r = await billActions(fakeDb(2345, ranges), "119-hr-1");
    expect(r.data).toHaveLength(2345);
    expect(r.capped).toBe(false);
    expect(ranges).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ]);
  });

  it("stops after one request for a usual bill, and after an exact page with an empty one", async () => {
    const one: [number, number][] = [];
    expect((await billActions(fakeDb(39, one), "119-s-5")).data).toHaveLength(39);
    expect(one).toHaveLength(1);
    const exact: [number, number][] = [];
    expect((await billActions(fakeDb(1000, exact), "119-hr-2")).data).toHaveLength(1000);
    expect(exact).toHaveLength(2);
  });
});

describe("CRS summaries and topics", () => {
  const text = ["# Laken Riley Act", "This bill requires detention.", "• theft,", "• burglary, or", "Also lets states sue.", "#\u00a0not a heading", "•\u00a0not a list"].join("\n\n");

  it("reads the stored text into a heading, paragraphs and one list per run of items", () => {
    expect(summaryBlocks(text)).toEqual([
      { kind: "heading", text: "Laken Riley Act" },
      { kind: "para", text: "This bill requires detention." },
      { kind: "list", items: ["theft,", "burglary, or"], ordered: false },
      { kind: "para", text: "Also lets states sue." },
      { kind: "para", text: "#\u00a0not a heading" },
      { kind: "para", text: "•\u00a0not a list" },
    ]);
    expect(summaryBlocks(null)).toEqual([]);
    expect(summaryBlocks("• 1. first\n\n• 2. second")).toEqual([{ kind: "list", items: ["first", "second"], ordered: true }]);
    expect(summaryBlocks("• 1. first\n\n• then")).toEqual([{ kind: "list", items: ["1. first", "then"], ordered: false }]);
    expect(summaryBlocks("\n\n  \n\n")).toEqual([]);
  });

  it("folds a long summary's later blocks away, and never ends what shows on a heading", () => {
    const para = (n: number) => ({ kind: "para" as const, text: "x".repeat(n) });
    const short = [para(100), para(200)];
    expect(splitSummary(short)).toEqual({ first: short, rest: [] });
    const long = [{ kind: "heading" as const, text: "Title" }, para(900), para(500), { kind: "heading" as const, text: "Sec. 2" }, para(1500), para(800)];
    const { first, rest } = splitSummary(long);
    expect(first.length + rest.length).toBe(long.length);
    expect(first.at(-1)).toEqual(para(1500));
    expect(rest).toEqual([para(800)]);
    // One huge first block still shows.
    expect(splitSummary([para(5000), para(5000)]).first).toHaveLength(1);
    // A heading then a long paragraph: both show.
    expect(splitSummary([{ kind: "heading", text: "T" }, para(4000), para(3000)]).first).toHaveLength(2);
  });

  it("groups topics by first letter, A to Z, anything else last", () => {
    const groups = topicGroups([{ subject: "Abortion" }, { subject: "agriculture" }, { subject: "Zoning" }, { subject: "9/11" }, { subject: "Banking" }]);
    expect(groups.map((g) => `${g.key}:${g.topics.length}`)).toEqual(["a:2", "b:1", "z:1", "other:1"]);
  });
});

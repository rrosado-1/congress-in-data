/**
 * The activity feed's SQL (supabase/migrations/20261208000000_activity_feed.sql), run in a real
 * Postgres (PGlite) with every migration applied: headline wording for each row type, which bill
 * stages and actions make a row, what the view leaves out, and the refresh function.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { statusFromRows, votePassed, type StatusRow } from "../src/bills/derive.js";
import type { BillType } from "../src/bills/parse.js";
import { BILL_STAGES } from "../src/bills/status.js";
import { FEED_STAGES, isFeedStage } from "../src/feed.js";
import { migratedDb } from "./pglite.js";

let db: PGlite;

beforeAll(async () => {
  db = await migratedDb();
}, 120_000);

afterAll(async () => {
  await db?.close();
});

async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await db.query<Record<string, T>>(sql, params);
  return Object.values(rows[0]!)[0] as T;
}

async function refresh(): Promise<{ refreshed_concurrently: boolean; feed_rows: number }> {
  const { rows } = await db.query<{ refreshed_concurrently: boolean; feed_rows: number }>("select * from refresh_activity_feed()");
  return rows[0]!;
}

interface FeedRow {
  id: string;
  kind: string;
  occurred_on: string;
  chamber: string | null;
  vote_id: string | null;
  bill_id: string | null;
  stage: string | null;
  headline: string;
  title: string | null;
  bill_name: string | null;
  result: string | null;
  yea: number | null;
  nay: number | null;
  nomination: boolean;
  election: boolean;
  bill_count: number | null;
}

async function feed(): Promise<Map<string, FeedRow>> {
  const { rows } = await db.query<FeedRow>("select *, occurred_on::text as occurred_on from activity_feed order by id");
  return new Map(rows.map((r) => [r.id, r]));
}

describe("headline wording", () => {
  type VoteCase = [chamber: string, question: string | null, result: string | null, bill: string | null, nomination: boolean, yea: number | null, nay: number | null, expected: string];
  const votes: VoteCase[] = [
    ["senate", "On the Cloture Motion", "Cloture Motion Rejected", "119-hr-4321", false, 47, 51, "Senate rejects cloture on H.R. 4321, 47–51"],
    ["senate", "On Cloture on the Motion to Proceed", "Cloture on the Motion to Proceed Agreed to", "119-s-5", false, 61, 38, "Senate invokes cloture on S. 5, 61–38"],
    ["senate", "On the Cloture Motion", "Cloture Motion Agreed to", null, true, 51, 47, "Senate invokes cloture on a nomination, 51–47"],
    ["house", "On Passage", "Passed", "119-hr-30", false, 263, 156, "House passes H.R. 30, 263–156"],
    ["house", "On Motion to Suspend the Rules and Pass, as Amended", "Failed", "119-hr-8552", false, 250, 170, "House rejects H.R. 8552, 250–170"],
    ["house", "On Agreeing to the Resolution", "Passed", "119-hres-9", false, 215, 209, "House agrees to H.Res. 9, 215–209"],
    ["senate", "On the Joint Resolution", "Joint Resolution Passed", "119-sjres-3", false, 52, 48, "Senate passes S.J.Res. 3, 52–48"],
    ["senate", "On the Concurrent Resolution", "Concurrent Resolution Agreed to", "119-sconres-7", false, 51, 48, "Senate agrees to S.Con.Res. 7, 51–48"],
    ["senate", "On Passage of the Bill", "Bill Passed", "119-hr-1", false, 51, 50, "Senate passes H.R. 1, 51–50"],
    ["senate", "On the Nomination", "Nomination Confirmed", null, true, 52, 47, "Senate confirms a nomination, 52–47"],
    ["senate", "On the Nomination", "Nomination Rejected", null, true, 48, 52, "Senate rejects a nomination, 48–52"],
    ["house", "On Agreeing to the Amendment", "Failed", "119-hr-4776", false, 180, 240, "House rejects an amendment to H.R. 4776, 180–240"],
    ["senate", "On the Amendment", "Amendment Agreed to", "119-hr-1", false, 50, 49, "Senate adopts an amendment to H.R. 1, 50–49"],
    ["senate", "On the Motion to Table", "Motion to Table Agreed to", "119-hr-1", false, 53, 47, "Senate agrees to a motion to table in debate on H.R. 1, 53–47"],
    ["senate", "On the Motion to Table the Amendment", "Motion to Table Failed", "119-hr-1", false, 40, 58, "Senate rejects a motion to table in debate on H.R. 1, 40–58"],
    ["house", "On Motion to Concur in the Senate Amendment", "Passed", "119-hr-4", false, 216, 213, "House agrees to the Senate's changes to H.R. 4, 216–213"],
    ["senate", "On the Motion to Concur in the House Amendment to the Senate Amendment", "Motion Agreed to", "119-s-146", false, 60, 40, "Senate agrees to the House's changes to S. 146, 60–40"],
    ["house", "On Agreeing to the Conference Report", "Passed", "119-hr-2670", false, 310, 118, "House agrees to the conference report on H.R. 2670, 310–118"],
    ["house", "On Passage, Objections of the President To The Contrary Notwithstanding", "Failed", "119-hr-7", false, 260, 170, "House sustains the veto of H.R. 7, 260–170"],
    ["senate", "On Overriding the Veto", "Veto Overridden", "119-sjres-11", false, 70, 30, "Senate votes to override the veto of S.J.Res. 11, 70–30"],
    ["house", "On Motion to Recommit", "Failed", "119-hr-22", false, 200, 215, "House rejects a motion to recommit H.R. 22, 200–215"],
    ["senate", "On the Motion to Proceed", "Motion to Proceed Agreed to", "119-s-5", false, 55, 45, "Senate agrees to a motion to proceed to S. 5, 55–45"],
    ["senate", "On the Motion to Discharge", "Motion to Discharge Rejected", "119-sjres-28", false, 47, 53, "Senate rejects a motion to discharge S.J.Res. 28, 47–53"],
    ["house", "On Ordering the Previous Question", "Passed", "119-hres-282", false, 216, 211, "House orders the previous question on H.Res. 282, 216–211"],
    ["senate", "On the Point of Order", "Well Taken", "119-hr-1", false, 51, 49, "Senate votes on a point of order on H.R. 1, 51–49"],
    ["senate", "On the Motion", "Motion Agreed to", null, false, 50, 48, "Senate agrees to a motion, 50–48"],
    ["house", "On Motion to Adjourn", "Failed", null, false, 10, 400, "House rejects a motion, 10–400"],
    ["house", "Quorum", null, null, false, null, null, "House quorum call"],
    // Wording the patterns don't know: the measure, and the result the chamber published, next to it.
    ["senate", "Guilty or Not Guilty", "Not Guilty", "119-hres-24", false, 43, 57, "Senate votes on H.Res. 24, 43–57"],
    ["house", "On Something New", "Passed", null, false, 1, 0, "House roll call 7"],
    // A result the rules can't read is "votes on", whatever the question.
    ["house", "On Passage", "Unclear", "119-hr-30", false, 210, 210, "House votes on H.R. 30, 210–210"],
  ];

  it.each(votes)("%s: %s / %s on %s", async (chamber, question, result, bill, nomination, yea, nay, expected) => {
    const headline = await one<string>(
      "select activity_feed_vote_headline($1::chamber, 'roll_call', $2, $3, $4, $5, $6, $7, 7, null, null)",
      [chamber, question, result, bill, nomination, yea, nay],
    );
    expect(headline).toBe(expected);
  });

  it("words a Speaker election by whether anyone won a majority, never by a candidate's name", async () => {
    const election = (winner: boolean | null) =>
      one<string>("select activity_feed_vote_headline('house', 'election', 'Election of the Speaker', 'Johnson (LA)', null, false, null, null, 2, $1, null)", [winner]);
    expect(await election(true)).toBe("House elects a Speaker");
    expect(await election(false)).toBe("House ballot for Speaker ends without a majority");
    expect(await election(null)).toBe("House votes for Speaker");
  });

  type StageCase = [bill: string, stage: string, detail: string, chamber: string | null, expected: string];
  const stages: StageCase[] = [
    ["119-hr-812", "reported", "REPORTED", "house", "H.R. 812 reported by a House committee"],
    ["119-s-99", "reported", "REPORTED", "senate", "S. 99 reported by a Senate committee"],
    ["119-hr-812", "passed_one_chamber", "PASS_OVER:HOUSE", "house", "H.R. 812 passed the House"],
    ["119-hr-812", "passed_both", "PASSED:BILL", null, "H.R. 812 passed both chambers"],
    ["119-hr-812", "passed_both", "PASS_BACK:SENATE", "senate", "H.R. 812 passed the Senate with changes"],
    ["119-hr-812", "presented", "PRESENTED", null, "H.R. 812 sent to the President"],
    ["119-s-99", "became_law", "ENACTED:SIGNED", null, "S. 99 became law"],
    ["119-s-99", "became_law", "ENACTED:VETO_OVERRIDE", null, "S. 99 became law over the President's veto"],
    ["119-s-99", "became_law", "ENACTED:TENDAYRULE", null, "S. 99 became law without the President's signature"],
    ["119-hjres-61", "vetoed", "PROV_KILL:VETO", null, "H.J.Res. 61 vetoed by the President"],
    ["119-hjres-61", "vetoed", "VETOED:POCKET", null, "H.J.Res. 61 pocket-vetoed by the President"],
    ["119-hjres-61", "vetoed", "VETOED:OVERRIDE_FAIL_ORIGINATING:HOUSE", "house", "Veto of H.J.Res. 61 sustained in the House"],
    ["119-hjres-61", "veto_overridden", "ENACTED:VETO_OVERRIDE", null, "Veto of H.J.Res. 61 overridden"],
    ["119-hr-8552", "failed", "PROV_KILL:SUSPENSIONFAILED", "house", "H.R. 8552 failed in the House under suspension of the rules"],
    ["119-s-5", "failed", "FAIL:SECOND:HOUSE", "house", "S. 5 failed in the House"],
    ["119-hres-9", "agreed_to", "PASSED:SIMPLERES", "house", "H.Res. 9 agreed to in the House"],
    ["119-sconres-7", "agreed_to", "PASSED:CONCURRENTRES", null, "S.Con.Res. 7 agreed to by both chambers"],
    ["119-hjres-1", "sent_to_states", "PASSED:CONSTAMEND", null, "H.J.Res. 1 sent to the states for ratification"],
  ];

  it.each(stages)("%s %s (%s)", async (bill, stage, detail, chamber, expected) => {
    const headline = await one<string>("select activity_feed_stage_headline($1, $2, $3, $4::chamber, null)", [bill, stage, detail, chamber]);
    expect(headline).toBe(expected);
  });

  it("leads with the measure's name when it has one", async () => {
    const vote = (question: string, result: string, bill: string | null, name: string | null) =>
      one<string>("select activity_feed_vote_headline('house', 'roll_call', $1, $2, $3, false, 237, 180, 7, null, $4)", [question, result, bill, name]);
    expect(await vote("On Passage", "Passed", "119-hr-3495", "Direct Seller and Real Estate Agent Harmonization Act")).toBe(
      "House passes Direct Seller and Real Estate Agent Harmonization Act, 237–180",
    );
    expect(await vote("On Agreeing to the Amendment", "Failed", "119-hr-30", "Laken Riley Act")).toBe("House rejects an amendment to Laken Riley Act, 237–180");
    expect(await vote("On Motion to Recommit", "Failed", "119-hr-30", "Laken Riley Act")).toBe("House rejects a motion to recommit Laken Riley Act, 237–180");
    expect(await vote("On Passage", "Passed", "119-hr-30", null)).toBe("House passes H.R. 30, 237–180");
    const stage = (name: string | null) =>
      one<string>("select activity_feed_stage_headline('119-hr-30', 'became_law', 'ENACTED:SIGNED', null, $1)", [name]);
    expect(await stage("Laken Riley Act")).toBe("Laken Riley Act became law");
    expect(await stage(null)).toBe("H.R. 30 became law");
  });

  it("takes a short title as a name and leaves a description out", async () => {
    const name = (title: string | null) => one<string | null>("select activity_feed_bill_name($1)", [title]);
    for (const [title, expected] of [
      ["Laken Riley Act", "Laken Riley Act"],
      ["Recruiting Families Using Data Act of 2025", "Recruiting Families Using Data Act of 2025"],
      ["Continuing Appropriations Act, 2027", "Continuing Appropriations Act, 2027"],
      ["Homeland Security and Further Additional Continuing Appropriations Act, 2026.", "Homeland Security and Further Additional Continuing Appropriations Act, 2026"],
      ["National Defense Authorization Act for Fiscal Year 2026", "National Defense Authorization Act for Fiscal Year 2026"],
      ["Epstein Files Transparency Act II", "Epstein Files Transparency Act II"],
      ["A Stronger Workforce for America Act", "A Stronger Workforce for America Act"],
      ["Lulu’s Law", "Lulu’s Law"],
      ["LACA", "LACA"],
      ["  GENIUS Act  ", "GENIUS Act"],
      ["To amend the Clean Air Act with respect to the ethanol waiver, and for other purposes.", null],
      ["A joint resolution terminating the national emergency declared with respect to energy.", null],
      ["An act to provide for reconciliation pursuant to title II of H. Con. Res. 14.", null],
      ["Providing for consideration of the bill (H.R. 3495) Direct Seller and Real Estate Agent Harmonization Act; and for other purposes", null],
      ["Making continuing appropriations for fiscal year 2027, and for other purposes", null],
      ["Reaffirming Iran remains the largest state sponsor of terrorism", null],
      ["Censuring Representative Al Green of Texas.", null],
      ["Motion to Proceed to S.J. Res. 209", null],
      ["H R 3383", null],
      ["H.R. 30", null],
      ["HR 30", null],
      ["S. 5", null],
      ["H.J.Res. 4", null],
      ["S. Con. Res. 9", null],
      ["H.R. 7148, as Amended", null],
      ["Senate amendment to H.R. 1968", null],
      ["Conference report", null],
      ["Of inquiry requesting the President to transmit certain documents", null],
      ["Relative to the death of the Honorable Jane Doe", null],
      ["To repeal the Jones Act", null],
      ["To reauthorize the Older Americans Act.", null],
      ["A bill to repeal the Affordable Care Act", null],
      ["A resolution supporting the Voting Rights Act", null],
      ["Motion to waive the Budget Act", null],
      ["TOP Act", "TOP Act"],
      ["SHIELD Act", "SHIELD Act"],
      ["Help Act", "Help Act"],
      ["", null],
      [null, null],
    ] as const) {
      expect(await name(title)).toBe(expected);
    }
  });

  type ChamberCase = [stage: string, detail: string, type: string, source: number | null, committees: string[] | null, expected: string | null];
  const chambers: ChamberCase[] = [
    ["passed_one_chamber", "PASS_OVER:SENATE", "hr", 9, null, "senate"],
    // A failed cloture vote changed the code but not the stage: the recording chamber decides.
    ["passed_one_chamber", "PROV_KILL:CLOTUREFAILED", "hr", 0, null, "senate"],
    ["reported", "REPORTED", "hr", 1, ["hsif00"], "house"],
    ["reported", "REPORTED", "hr", 9, ["ssfi00"], "senate"],
    ["reported", "REPORTED", "sres", 9, null, "senate"],
    ["failed", "PROV_KILL:SUSPENSIONFAILED", "hr", 9, null, "house"],
    ["failed", "FAIL:SECOND:SENATE", "hr", 0, null, "senate"],
    ["passed_both", "PASSED:BILL", "hr", 0, null, null],
    ["passed_both", "PASS_BACK:HOUSE", "s", 2, null, "house"],
    ["passed_both", "CONFERENCE:PASSED:SENATE", "hr", 0, null, null],
    ["presented", "PRESENTED", "hr", 2, null, null],
    ["became_law", "ENACTED:SIGNED", "s", 9, null, null],
    ["vetoed", "PROV_KILL:VETO", "hr", 9, null, null],
    ["vetoed", "VETOED:OVERRIDE_FAIL_SECOND:SENATE", "hr", 0, null, "senate"],
    ["veto_overridden", "ENACTED:VETO_OVERRIDE", "hr", 0, null, null],
    ["agreed_to", "PASSED:SIMPLERES", "hres", 2, null, "house"],
    ["agreed_to", "PASSED:SIMPLERES", "sres", 0, null, "senate"],
    ["agreed_to", "PASSED:CONCURRENTRES", "hconres", 0, null, null],
    ["sent_to_states", "PASSED:CONSTAMEND", "hjres", 0, null, null],
  ];

  it.each(chambers)("places %s (%s) on %s in a chamber", async (stage, detail, type, source, committees, expected) => {
    const chamber = await one<string | null>("select activity_feed_stage_chamber($1, $2, $3, $4::smallint, $5::text[])", [stage, detail, type, source, committees]);
    expect(chamber).toBe(expected);
  });

  it("counts new bills per chamber in words", async () => {
    expect(await one("select activity_feed_count_headline('house', 38)")).toBe("38 bills and resolutions introduced in the House");
    expect(await one("select activity_feed_count_headline('senate', 1)")).toBe("1 bill or resolution introduced in the Senate");
  });

  it("labels every bill type, and nothing else", async () => {
    const label = (id: string | null) => one<string | null>("select activity_feed_bill_label($1)", [id]);
    expect(await label("119-hr-30")).toBe("H.R. 30");
    expect(await label("119-hconres-2")).toBe("H.Con.Res. 2");
    expect(await label("119-sres-100")).toBe("S.Res. 100");
    expect(await label("119-hjres-1")).toBe("H.J.Res. 1");
    expect(await label("119-treatydoc-1")).toBeNull();
    expect(await label("PN123")).toBeNull();
    expect(await label(null)).toBeNull();
  });

  it("reads a roll call's result as the bill status does", async () => {
    const results = [
      "Passed", "Failed", "Agreed to", "Not Agreed to", "Bill Passed", "Cloture Motion Rejected", "Cloture Motion Agreed to",
      "Nomination Confirmed", "Veto Sustained", "Veto Not Sustained", "Veto Overridden", "Motion to Table Agreed to",
      "Motion to Table Failed", "Amendment Rejected", "Guilty", "Not Guilty", "Johnson (LA)", "Well Taken", "Concurred",
      "Joint Resolution Defeated", "Resolution Agreed to", "", "  ",
    ];
    for (const r of results) {
      expect(await one<boolean | null>("select activity_feed_vote_passed($1)", [r]), r).toBe(votePassed(r));
    }
    expect(await one("select activity_feed_vote_passed(null)")).toBeNull();
  });
});

describe("which steps make a bill row", () => {
  it("is the same list in the view as in the sync", async () => {
    for (const stage of Object.keys(BILL_STAGES)) {
      expect(await one<boolean>("select activity_feed_counts_stage($1)", [stage]), stage).toBe(isFeedStage(stage));
    }
    expect(await one("select activity_feed_counts_stage(null)")).toBe(false);
  });

  it("leaves out introduction and referral, keeps committee reports and everything after", () => {
    expect(isFeedStage("introduced")).toBe(false);
    expect(isFeedStage("referred")).toBe(false);
    expect(isFeedStage("reported")).toBe(true);
    expect([...FEED_STAGES].sort()).toEqual(Object.keys(BILL_STAGES).filter((s) => s !== "introduced" && s !== "referred").sort());
  });
});

describe("the view", () => {
  interface Bill {
    id: string;
    type: BillType;
    number: number;
    title: string;
    introduced: string;
    actions: { date: string; text: string; source?: number; code?: string; votes?: string[]; committees?: string[] }[];
  }

  const H = 2; // House floor
  const HC = 1; // House committee
  const S = 0; // Senate

  // Each bill's actions as the sync stores them; its status is derived by the real status code.
  const bills: Bill[] = [
    {
      // Referred, then cosponsors and a hearing: nothing that sets a feed stage.
      id: "119-hr-101", type: "hr", number: 101, title: "Referred Only Act", introduced: "2026-03-02",
      actions: [
        { date: "2026-03-02", text: "Introduced in House", source: 9, code: "Intro-H" },
        { date: "2026-03-02", text: "Referred to the House Committee on the Judiciary.", source: H, committees: ["hsju00"] },
        { date: "2026-03-03", text: "Sponsor introductory remarks on measure. (CR H1234)", source: H },
        { date: "2026-03-04", text: "Subcommittee Hearings Held", source: HC, committees: ["hsju01"] },
      ],
    },
    {
      // Reported by a House committee: a row, in the House.
      id: "119-hr-102", type: "hr", number: 102, title: "Reported Act", introduced: "2026-03-02",
      actions: [
        { date: "2026-03-02", text: "Introduced in House", source: 9, code: "Intro-H" },
        { date: "2026-03-02", text: "Referred to the House Committee on Energy and Commerce.", source: H, committees: ["hsif00"] },
        { date: "2026-03-04", text: "Reported (Amended) by the Committee on Energy and Commerce. H. Rept. 119-45.", source: H, committees: ["hsif00"] },
      ],
    },
    {
      // Passed the House by roll call 50: a row that cites the vote.
      id: "119-hr-103", type: "hr", number: 103, title: "Passed House Act", introduced: "2026-03-02",
      actions: [
        { date: "2026-03-02", text: "Introduced in House", source: 9, code: "Intro-H" },
        { date: "2026-03-02", text: "Referred to the House Committee on the Judiciary.", source: H, committees: ["hsju00"] },
        { date: "2026-03-04", text: "On passage Passed by recorded vote: 220 - 211 (Roll no. 50).", source: H, votes: ["h-119-2-50"] },
      ],
    },
    {
      // A Senate bill reported in the Senate.
      id: "119-s-201", type: "s", number: 201, title: "Senate Reported Act", introduced: "2026-03-03",
      actions: [
        { date: "2026-03-03", text: "Introduced in Senate", source: 9, code: "10000" },
        { date: "2026-03-03", text: "Read twice and referred to the Committee on Finance.", source: S, committees: ["ssfi00"] },
        { date: "2026-03-05", text: "Committee on Finance. Reported by Senator Doe without amendment. Without written report.", source: S, committees: ["ssfi00"] },
      ],
    },
    {
      // A simple resolution agreed to in the House.
      id: "119-hres-50", type: "hres", number: 50, title: "Expressing support.", introduced: "2026-03-03",
      actions: [
        { date: "2026-03-03", text: "Submitted in House", source: 9, code: "1025" },
        { date: "2026-03-05", text: "On agreeing to the resolution Agreed to by voice vote.", source: H },
      ],
    },
  ];

  beforeAll(async () => {
    for (const b of bills) {
      const rows: StatusRow[] = b.actions.map((a, seq) => ({
        seq,
        action_date: a.date,
        text: a.text,
        action_code: a.code ?? null,
        source_system: a.source ?? null,
        vote_ids: a.votes ?? null,
        committee_codes: a.committees ?? null,
      }));
      const status = statusFromRows({ id: b.id, billType: b.type, number: b.number, title: b.title, laws: [] }, rows);
      await db.query(
        `insert into bills (id, congress, bill_type, number, title, introduced_date, origin_chamber, status_stage, status_date, status_detail, status_seq)
         values ($1, 119, $2, $3, $4, $5, $6::chamber, $7, $8, $9, $10)`,
        [b.id, b.type, b.number, b.title, b.introduced, b.type.startsWith("h") ? "house" : "senate", status.stage, status.date, status.detail, status.seq],
      );
      for (const r of rows) {
        await db.query(
          `insert into bill_actions (bill_id, seq, action_date, source_system, action_code, text, vote_ids, committee_codes)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [b.id, r.seq, r.action_date, r.source_system, r.action_code, r.text, r.vote_ids, r.committee_codes],
        );
      }
    }
    const vote = (id: string, chamber: string, roll: number, at: string, fields: Record<string, unknown>) =>
      db.query(
        `insert into votes (id, chamber, congress, session, roll_number, voted_at, question, title, result, bill_id, nomination_ref, official_totals, status, kind, source_url)
         values ($1, $2::chamber, 119, 2, $3, $4, $5, $6, $7, $8, $9, $10, coalesce($11, 'published')::publish_status, coalesce($12, 'roll_call'), 'https://example.test')`,
        [id, chamber, roll, at, fields.question ?? null, fields.title ?? null, fields.result ?? null, fields.bill ?? null, fields.nomination ?? null,
          fields.totals ?? { yea: 0, nay: 0, present: 0, not_voting: 0 }, fields.status ?? null, fields.kind ?? null],
      );
    // 11:30 PM Eastern on March 4 is March 5 in UTC.
    await vote("h-119-2-50", "house", 50, "2026-03-05T04:30:00Z", { question: "On Passage", title: "Passed House Act", result: "Passed", bill: "119-hr-103", totals: { yea: 220, nay: 211, present: 0, not_voting: 2 } });
    await vote("s-119-2-80", "senate", 80, "2026-03-05T18:00:00Z", { question: "On the Nomination", title: "Jane Doe, of Ohio, to be a Judge", result: "Nomination Confirmed", nomination: "PN123", totals: { yea: 52, nay: 47, present: 0, not_voting: 1 } });
    // A House roll call under the name the Clerk gave that day; a Senate one, whose title describes the motion.
    await vote("h-119-2-52", "house", 52, "2026-03-05T05:00:00Z", { question: "On Motion to Recommit", title: "Old Name Act", result: "Failed", bill: "119-hr-103", totals: { yea: 200, nay: 215, present: 0, not_voting: 2 } });
    await vote("s-119-2-81", "senate", 81, "2026-03-05T19:00:00Z", { question: "On the Cloture Motion", title: "Motion to Invoke Cloture: H.R. 103", result: "Cloture Motion Agreed to", bill: "119-hr-103", totals: { yea: 61, nay: 38, present: 0, not_voting: 1 } });
    await vote("h-119-2-51", "house", 51, "2026-03-05T15:00:00Z", { question: "On Passage", result: "Passed", bill: "119-hr-999", status: "quarantined", totals: { yea: 1, nay: 0, present: 0, not_voting: 0 } });
    await vote("h-119-2-1", "house", 1, "2026-01-03T17:00:00Z", {
      question: "Election of the Speaker", result: "Johnson (LA)", kind: "election",
      totals: { yea: 0, nay: 0, present: 2, not_voting: 1, candidates: [{ candidate: "Johnson (LA)", total: 218 }, { candidate: "Jeffries", total: 215 }, { candidate: "Present", total: 2 }] },
    });
  });

  it("can't be refreshed concurrently until it has been filled once, then always is", async () => {
    await db.exec("refresh materialized view activity_feed with no data");
    await expect(db.query("select count(*) from activity_feed")).rejects.toThrow(/has not been populated/);
    const first = await refresh();
    expect(first.refreshed_concurrently).toBe(false);
    const second = await refresh();
    expect(second.refreshed_concurrently).toBe(true);
    expect(Number(second.feed_rows)).toBe(Number(first.feed_rows));
  });

  it("has a row for each published roll call, and none for a quarantined one", async () => {
    const rows = await feed();
    const passed = rows.get("vote:h-119-2-50")!;
    expect(passed).toMatchObject({ kind: "vote", chamber: "house", bill_id: "119-hr-103", headline: "House passes Passed House Act, 220–211", bill_name: "Passed House Act", result: "Passed", yea: 220, nay: 211, nomination: false });
    expect(passed.occurred_on).toBe("2026-03-04"); // the Eastern day
    expect(rows.get("vote:s-119-2-80")).toMatchObject({ headline: "Senate confirms a nomination, 52–47", nomination: true, title: "Jane Doe, of Ohio, to be a Judge", bill_name: null });
    expect(rows.get("vote:h-119-2-52")).toMatchObject({ headline: "House rejects a motion to recommit Old Name Act, 200–215", bill_name: "Old Name Act" });
    expect(rows.get("vote:s-119-2-81")).toMatchObject({ headline: "Senate invokes cloture on Passed House Act, 61–38", bill_name: "Passed House Act" });
    expect(rows.get("vote:h-119-2-1")).toMatchObject({ headline: "House elects a Speaker", election: true, yea: null, nay: null });
    expect(rows.has("vote:h-119-2-51")).toBe(false);
  });

  it("has a row for a bill at a feed stage, on the day it got there, and none for referrals and cosponsors", async () => {
    const rows = await feed();
    expect(rows.has("stage:119-hr-101")).toBe(false);
    expect(rows.get("stage:119-hr-102")).toMatchObject({ kind: "bill_stage", stage: "reported", chamber: "house", occurred_on: "2026-03-04", headline: "Reported Act reported by a House committee", title: "Reported Act", bill_name: "Reported Act" });
    expect(rows.get("stage:119-hr-103")).toMatchObject({ stage: "passed_one_chamber", chamber: "house", vote_id: "h-119-2-50", headline: "Passed House Act passed the House" });
    expect(rows.get("stage:119-s-201")).toMatchObject({ stage: "reported", chamber: "senate", occurred_on: "2026-03-05", headline: "Senate Reported Act reported by a Senate committee" });
    expect(rows.get("stage:119-hres-50")).toMatchObject({ stage: "agreed_to", chamber: "house", headline: "H.Res. 50 agreed to in the House", bill_name: null });
  });

  it("counts new bills per chamber and day", async () => {
    const rows = await feed();
    expect(rows.get("introduced:119:house:2026-03-02")).toMatchObject({ kind: "bills_introduced", bill_count: 3, headline: "3 bills and resolutions introduced in the House" });
    expect(rows.get("introduced:119:house:2026-03-03")).toMatchObject({ bill_count: 1, headline: "1 bill or resolution introduced in the House" });
    expect(rows.get("introduced:119:senate:2026-03-03")).toMatchObject({ chamber: "senate", bill_count: 1 });
  });

  it("moves a bill's row when it reaches its next stage", async () => {
    await db.query(
      "insert into bill_actions (bill_id, seq, action_date, source_system, text) values ('119-hr-103', 3, '2026-03-10', 0, 'Passed Senate without amendment by Unanimous Consent.')",
    );
    await db.query("update bills set status_stage = 'passed_both', status_date = '2026-03-10', status_detail = 'PASSED:BILL', status_seq = 3 where id = '119-hr-103'");
    await refresh();
    const row = (await feed()).get("stage:119-hr-103")!;
    expect(row).toMatchObject({ stage: "passed_both", occurred_on: "2026-03-10", chamber: null, vote_id: null, headline: "Passed House Act passed both chambers" });
  });

  it("is readable by visitors, and only the sync can refresh it", async () => {
    try {
      await db.exec("set role anon");
      expect(Number(await one("select count(*) from activity_feed"))).toBeGreaterThan(0);
      await expect(db.query("select * from refresh_activity_feed()")).rejects.toThrow(/permission denied/);
      await expect(db.query("select activity_feed_bill_label('119-hr-1')")).rejects.toThrow(/permission denied/);
      await expect(db.query("delete from activity_feed")).rejects.toThrow(/permission denied|cannot change materialized view/);
      // Postgres 17 added a MAINTAIN privilege that allows a refresh; Supabase's default grants would include it.
      await expect(db.query("refresh materialized view activity_feed")).rejects.toThrow(/must be owner|permission denied/);
    } finally {
      await db.exec("reset role");
    }
    for (const role of ["anon", "authenticated"]) {
      expect(await one(`select has_table_privilege('${role}', 'activity_feed', 'MAINTAIN')`), role).toBe(false);
      expect(await one(`select has_table_privilege('${role}', 'activity_feed', 'SELECT')`), role).toBe(true);
    }
  });
});

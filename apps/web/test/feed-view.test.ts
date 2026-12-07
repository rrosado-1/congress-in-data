import { describe, expect, it } from "vitest";
import {
  addDays,
  billsListHref,
  countRows,
  cutTitle,
  dayHeading,
  easternToday,
  feedFullText,
  feedHref,
  feedWindow,
  groupByDay,
  newerUntil,
  rangeText,
  rowHref,
  subline,
  tallyLine,
  timeOfDay,
  type FeedRow,
} from "../lib/feed-view";
import type { PartyTally } from "../lib/vote-math";

const row = (over: Partial<FeedRow> & Pick<FeedRow, "id" | "kind" | "occurred_on">): FeedRow => ({
  occurred_at: null,
  congress: 119,
  chamber: "house",
  vote_id: null,
  bill_id: null,
  stage: null,
  headline: "",
  title: null,
  bill_name: null,
  question: null,
  result: null,
  roll_number: null,
  yea: null,
  nay: null,
  nomination: false,
  election: false,
  bill_count: null,
  ...over,
});

// 11:30 PM Eastern on Thursday, March 5, 2026 (already March 6 in UTC).
const NOW = new Date("2026-03-06T04:30:00Z");

describe("the feed's days", () => {
  it("counts today in Washington, not UTC", () => {
    expect(easternToday(NOW)).toBe("2026-03-05");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
  });

  it("shows the latest 7 days by default, and any earlier 7 days on request", () => {
    expect(feedWindow({}, NOW)).toEqual({ until: "2026-03-05", from: "2026-02-27", chamber: "all", latest: true, today: "2026-03-05" });
    expect(feedWindow({ until: "2026-01-10", chamber: "senate" }, NOW)).toMatchObject({ until: "2026-01-10", from: "2026-01-04", chamber: "senate", latest: false });
  });

  it("falls back to the latest week for days that aren't real, in the future or before the 119th", () => {
    for (const until of ["2026-02-30", "2025-02-29", "2026-13-01", "2026-12-32", "2026-00-10", "2026-02-00", "2027-01-01", "2026-03-05", "2024-12-31", "yesterday", "2026-1-1"]) {
      expect(feedWindow({ until }, NOW).until, until).toBe("2026-03-05");
    }
    expect(feedWindow({ chamber: "both" }, NOW).chamber).toBe("all");
  });

  it("links pages by their last day, leaving defaults out", () => {
    const w = feedWindow({ until: "2026-02-20" }, NOW);
    expect(feedHref(w, { until: "2026-02-20", chamber: "house" })).toBe("/?until=2026-02-20&chamber=house");
    expect(feedHref(w, { until: "2026-03-05", chamber: "all" })).toBe("/");
    expect(newerUntil(w)).toBe("2026-02-27");
    expect(newerUntil(feedWindow({ until: "2026-03-01" }, NOW))).toBe("2026-03-05");
    expect(newerUntil(feedWindow({}, NOW))).toBeNull();
  });

  it("names days and ranges", () => {
    expect(dayHeading("2026-03-05", "2026-03-05")).toBe("Today, Thursday, March 5");
    expect(dayHeading("2026-03-04", "2026-03-05")).toBe("Yesterday, Wednesday, March 4");
    expect(dayHeading("2026-03-02", "2026-03-05")).toBe("Monday, March 2");
    expect(dayHeading("2025-12-31", "2026-03-05")).toBe("Wednesday, December 31, 2025");
    expect(rangeText("2026-02-27", "2026-03-05")).toBe("Feb 27 – Mar 5, 2026");
    expect(rangeText("2026-03-01", "2026-03-07")).toBe("Mar 1 – 7, 2026");
    expect(rangeText("2025-12-29", "2026-01-04")).toBe("Dec 29, 2025 – Jan 4, 2026");
    expect(timeOfDay("2026-03-05T20:12:00Z")).toBe("3:12 PM");
  });
});

describe("grouping", () => {
  it("puts days newest first; in a day, roll calls newest first, then bill steps, then new-bill counts", () => {
    const rows = [
      row({ id: "introduced:119:senate:2026-03-04", kind: "bills_introduced", occurred_on: "2026-03-04", chamber: "senate" }),
      row({ id: "stage:119-hr-1", kind: "bill_stage", occurred_on: "2026-03-04", chamber: null }),
      row({ id: "vote:h-119-2-50", kind: "vote", occurred_on: "2026-03-04", occurred_at: "2026-03-04T15:00:00Z" }),
      row({ id: "introduced:119:house:2026-03-04", kind: "bills_introduced", occurred_on: "2026-03-04" }),
      row({ id: "vote:h-119-2-51", kind: "vote", occurred_on: "2026-03-04", occurred_at: "2026-03-04T19:00:00Z" }),
      row({ id: "vote:s-119-2-9", kind: "vote", occurred_on: "2026-03-05", occurred_at: "2026-03-05T15:00:00Z", chamber: "senate" }),
    ];
    const days = groupByDay(rows);
    expect(days.map((d) => d.day)).toEqual(["2026-03-05", "2026-03-04"]);
    expect(days[1]!.rows.map((r) => r.id)).toEqual([
      "vote:h-119-2-51",
      "vote:h-119-2-50",
      "stage:119-hr-1",
      "introduced:119:house:2026-03-04",
      "introduced:119:senate:2026-03-04",
    ]);
  });

  it("sums the page for the side panel", () => {
    const rows = [
      row({ id: "vote:a", kind: "vote", occurred_on: "2026-03-04" }),
      row({ id: "vote:b", kind: "vote", occurred_on: "2026-03-04" }),
      row({ id: "stage:c", kind: "bill_stage", occurred_on: "2026-03-04" }),
      row({ id: "introduced:d", kind: "bills_introduced", occurred_on: "2026-03-04", bill_count: 38 }),
      row({ id: "introduced:e", kind: "bills_introduced", occurred_on: "2026-03-03", bill_count: 12 }),
    ];
    expect(countRows(rows)).toEqual({ votes: 2, billSteps: 1, introduced: 50 });
  });
});

describe("links", () => {
  it("sends roll calls to the vote page, bill steps to the bill page, counts to the bills list", () => {
    expect(rowHref(row({ id: "vote:h-119-2-50", kind: "vote", occurred_on: "2026-03-04", vote_id: "h-119-2-50" }), 119)).toBe("/votes/h-119-2-50");
    expect(rowHref(row({ id: "stage:119-s-5", kind: "bill_stage", occurred_on: "2026-03-04", bill_id: "119-s-5" }), 119)).toBe("/bills/119/s/5");
    expect(rowHref(row({ id: "introduced:119:senate:2026-03-04", kind: "bills_introduced", occurred_on: "2026-03-04", chamber: "senate" }), 119)).toBe(
      "/bills?chamber=senate",
    );
    expect(rowHref(row({ id: "introduced:119:house:2027-01-02", kind: "bills_introduced", occurred_on: "2027-01-02" }), 120)).toBe(
      "/bills?congress=119&chamber=house",
    );
  });

  it("links nothing for a bill step without a bill page, and the plain list for no chamber", () => {
    expect(rowHref(row({ id: "stage:119-hconres-2", kind: "bill_stage", occurred_on: "2026-03-04", bill_id: "119-hconres-2" }), 119)).toBe("/bills/119/hconres/2");
    expect(rowHref(row({ id: "stage:x", kind: "bill_stage", occurred_on: "2026-03-04", bill_id: "119-treatydoc-1" }), 119)).toBeNull();
    expect(rowHref(row({ id: "stage:y", kind: "bill_stage", occurred_on: "2026-03-04" }), 119)).toBeNull();
    expect(billsListHref(null, 119, 119)).toBe("/bills");
  });
});

describe("party tallies", () => {
  const t = (caucus: string, yea: number, nay: number, independents = 0): PartyTally => ({ caucus, yea, nay, present: 0, not_voting: 0, independents });

  it("marks a group that counts independents with an asterisk, as the vote pages do", () => {
    expect(tallyLine([t("D", 45, 2, 2), t("R", 0, 53)])).toBe("Democrats* 45–2 · Republicans 0–53");
    expect(tallyLine([t("D", 200, 10), t("R", 210, 5), t("I", 1, 0, 1)])).toBe("Democrats 200–10 · Republicans 210–5 · Independents 1–0");
    expect(tallyLine([])).toBe("");
  });
});

describe("titles", () => {
  it("cuts long titles at a word", () => {
    expect(cutTitle("Short title")).toBe("Short title");
    const long = "To amend title 38, United States Code, to " + "improve the benefits of veterans ".repeat(10);
    const cut = cutTitle(long, 80);
    expect(cut.length).toBeLessThanOrEqual(81);
    expect(cut.endsWith("…")).toBe(true);
    expect(cutTitle(null)).toBe("");
  });

  it("puts the number under a headline that names the measure, else the title", () => {
    const vote = { id: "vote:h-119-2-50", kind: "vote" as const, occurred_on: "2026-12-03", bill_id: "119-hr-3495", roll_number: 50 };
    const title = "Direct Seller and Real Estate Agent Harmonization Act";
    expect(subline(row({ ...vote, title, bill_name: title }))).toBe("H.R. 3495");
    expect(subline(row({ ...vote, title: "Providing for consideration of the bill (H.R. 3495)" }))).toBe("Providing for consideration of the bill (H.R. 3495)");
    expect(subline(row({ ...vote, title: "H R 3495" }))).toBe("H.R. 3495");
    expect(subline(row({ id: "stage:119-hr-30", kind: "bill_stage", occurred_on: "2026-12-03", bill_id: "119-hr-30", title: "Laken Riley Act", bill_name: "Laken Riley Act" }))).toBe("H.R. 30");
    expect(subline(row({ id: "stage:119-hres-9", kind: "bill_stage", occurred_on: "2026-12-03", bill_id: "119-hres-9", title: "Expressing support." }))).toBe("Expressing support.");
  });
});

describe("feedFullText", () => {
  const vote = (over: Partial<FeedRow>) =>
    row({ id: "v", kind: "vote", occurred_on: "2026-12-03", vote_id: "senate-119-2-600", roll_number: 600, ...over });
  const longRule =
    "Providing for consideration of the bill (H.R. 11142) Stop Insider Trading Act; providing for consideration of the bill (H.R. 3495) Direct Seller and Real Estate Agent Harmonization Act; and providing for consideration of the bill (H.R. 5267) to do something else";

  it("offers the bill's title behind a roll call that names it only by number", () => {
    const r = vote({ headline: "Senate passes H.J.Res. 210, 51–46", title: "H.J. Res. 210", bill_id: "119-hjres-210" });
    expect(feedFullText(r, { billTitle: "Providing for congressional disapproval of the rule." })).toEqual({
      text: "Providing for congressional disapproval of the rule.",
      label: "H.J.Res. 210",
    });
    const motion = vote({ headline: "Senate agrees to a motion to proceed to S.J.Res. 210, 51–46", title: "Motion to Proceed to S.J. Res. 210", bill_id: "119-sjres-210" });
    expect(feedFullText(motion, { billTitle: "A joint resolution providing for disapproval." })?.label).toBe("S.J.Res. 210");
  });

  it("reads a Clerk title that's only a number as the number, and offers the bill's title", () => {
    const r = vote({ chamber: "house", headline: "House passes H.R. 4776, 220–200", title: "H R 4776", bill_id: "119-hr-4776" });
    expect(feedFullText(r, { billTitle: "To amend the Act." })).toEqual({ text: "To amend the Act.", label: "H.R. 4776" });
    expect(feedFullText({ ...r, bill_name: "SPEED Act", headline: "House passes SPEED Act, 220–200" }, { billTitle: "SPEED Act" })).toBeNull();
  });

  it("offers a roll call's whole title when the line under the headline cut it", () => {
    const r = vote({ headline: "House agrees to H.Res. 1679, 212–206", title: longRule.slice(0, 200), bill_id: "119-hres-1679" });
    expect(subline(r).endsWith("…")).toBe(true);
    expect(feedFullText(r, { voteTitle: longRule, billTitle: longRule })).toEqual({ text: longRule });
    // Without the whole title, the feed's copy, marked as cut.
    expect(feedFullText(r, {})?.text).toBe(`${longRule.slice(0, 200).trimEnd()}…`);
  });

  it("offers nothing when the row already shows it all", () => {
    const named = vote({ headline: "House passes American Franchise Act, 231–187", title: "American Franchise Act", bill_id: "119-hr-5267", bill_name: "American Franchise Act" });
    expect(feedFullText(named, { billTitle: "American Franchise Act" })).toBeNull();
    const nomination = vote({ headline: "Senate confirms a nomination, 56–43", title: "Confirmation: Peter M. Mansfield, of Louisiana, to be U.S. District Judge" });
    expect(feedFullText(nomination, {})).toBeNull();
    const step = row({ id: "b", kind: "bill_stage", occurred_on: "2026-12-03", bill_id: "119-s-5848", headline: "S. 5848 passed the Senate", title: "A bill to make technical changes." });
    expect(feedFullText(step, { billTitle: "A bill to make technical changes." })).toBeNull();
    expect(feedFullText(row({ id: "n", kind: "bills_introduced", occurred_on: "2026-12-03", headline: "15 bills introduced" }), {})).toBeNull();
  });

  it("offers a bill step's whole title when the line under it is cut", () => {
    const t = `A resolution commemorating ${"the many people who responded, ".repeat(8)}and expressing condolences.`;
    const step = row({ id: "b", kind: "bill_stage", occurred_on: "2026-12-03", bill_id: "119-sres-984", headline: "S.Res. 984 agreed to in the Senate", title: t.slice(0, 200) });
    expect(feedFullText(step, { billTitle: t })).toEqual({ text: t });
  });
});

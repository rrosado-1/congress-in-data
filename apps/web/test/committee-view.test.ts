import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { countText, groupCommittees, type MemberRecord } from "../lib/bill-view";
import {
  activityKind,
  activityLabel,
  billFunnel,
  committeeBills,
  committeeHref,
  committeeLeaders,
  committeePageState,
  committeesHref,
  committeeTree,
  compareRoster,
  congressGovCommitteeUrl,
  isActivityFilter,
  isFullCommittee,
  memberSeats,
  noSeatsReason,
  normalizeTitle,
  parseCommitteeCode,
  partySplit,
  percentText,
  rosterMembers,
  rostersByCode,
  rosterSides,
  runningRosters,
  seatText,
  sumCounts,
  titleLabel,
  type BillCounts,
  type CommitteeActivity,
  type CommitteeCongressRow,
  type RosterMemberRecord,
  type StintRow,
} from "../lib/committee-view";

/**
 * Real rosters: congress-legislators' committee-membership-current.json as the probe saved it on
 * Dec 2, 2026 (packages/sync/test/fixtures/committees). Members get synthetic records: the roster
 * file carries no party, so each member's party here follows their side (the 119th's majority is
 * Republican), except the three independents, as the live members table has them: King and Sanders
 * caucus with the Democrats, Kiley with the Republicans.
 */
type RosterEntry = { name: string; party: "majority" | "minority"; rank?: number; title?: string; bioguide: string; chamber?: string };
const MEMBERSHIP = JSON.parse(
  readFileSync(new URL("../../../packages/sync/test/fixtures/committees/congress-legislators-committee-membership-current.json", import.meta.url), "utf8"),
) as Record<string, RosterEntry[]>;

const FIRST = "2026-12-02";
const INDEPENDENTS: Record<string, string> = { K000383: "Democrat", S000033: "Democrat", K000401: "Republican" };

/** The sync's code for a roster key: HSJU to hsju00, HSJU08 to hsju08 (the two hl codes aren't needed here). */
function codeFor(key: string): string {
  return (key.length === 4 ? `${key}00` : key).toLowerCase();
}

function stintsFor(keys: string[], firstSeen = FIRST, lastSeen = FIRST): StintRow[] {
  return keys.flatMap((key) =>
    MEMBERSHIP[key]!.map((e) => ({
      committee_code: codeFor(key),
      bioguide_id: e.bioguide,
      side: e.party,
      rank: e.rank ?? null,
      title: e.title ?? null,
      first_seen: firstSeen,
      last_seen: lastSeen,
    })),
  );
}

function membersFor(keys: string[]): Map<string, RosterMemberRecord> {
  const out = new Map<string, RosterMemberRecord>();
  for (const key of keys) {
    for (const e of MEMBERSHIP[key]!) {
      const words = e.name.split(" ");
      const caucus = INDEPENDENTS[e.bioguide];
      const party = caucus ? "Independent" : e.party === "majority" ? "Republican" : "Democrat";
      const chamber = e.chamber ?? (key.startsWith("S") ? "senate" : "house");
      out.set(e.bioguide, {
        bioguide_id: e.bioguide,
        first_name: words[0]!,
        last_name: words[words.length - 1]!,
        full_name: e.name,
        terms: [{ chamber, state: "XX", party, caucus: caucus ?? null, start_date: "2025-01-03", end_date: null }],
        party_periods: [],
      });
    }
  }
  return out;
}

function roster(key: string, asOf = FIRST) {
  return rosterMembers(stintsFor([key]), membersFor([key]), asOf, FIRST);
}

describe("committee codes", () => {
  it("takes Congress.gov's codes in any case and says which address is canonical", () => {
    expect(parseCommitteeCode("hsju00")).toEqual({ code: "hsju00", canonical: true });
    expect(parseCommitteeCode("HSJU00")).toEqual({ code: "hsju00", canonical: false });
    expect(parseCommitteeCode("hlqj00")).toEqual({ code: "hlqj00", canonical: true });
    for (const bad of ["", "hsju", "hsju0", "hsju000", "hs-j00", "hsju0a", "../x", "hsju00 ", "%20hsju00"]) expect(parseCommitteeCode(bad)).toBeNull();
  });

  it("knows a full committee by its 00", () => {
    expect(isFullCommittee("hsju00")).toBe(true);
    expect(isFullCommittee("hsju08")).toBe(false);
  });
});

describe("titles", () => {
  it("normalizes every title the roster file uses, and the stored values", () => {
    const seen = new Set(Object.values(MEMBERSHIP).flatMap((r) => r.map((e) => e.title).filter((t): t is string => !!t)));
    // The probe's titles (phase4-plan.md, Sources): every one is known.
    for (const t of seen) expect(normalizeTitle(t), t).not.toBeNull();
    expect(normalizeTitle("Chairman")).toBe("chair");
    expect(normalizeTitle("Chairwoman")).toBe("chair");
    expect(normalizeTitle("Vice Chairwoman")).toBe("vice_chair");
    expect(normalizeTitle("Cochairman")).toBe("co_chair");
    expect(normalizeTitle("ranking_member")).toBe("ranking_member");
    expect(normalizeTitle("Ex Officio")).toBe("ex_officio");
    expect(normalizeTitle("Secretary")).toBeNull();
    expect(normalizeTitle(null)).toBeNull();
    expect(titleLabel("co_chair")).toBe("Co-Chair");
    expect(titleLabel("Vice Chairman")).toBe("Vice Chair");
  });
});

describe("rosters", () => {
  it("puts each side in rank order with the chair and ranking member first", () => {
    const sides = rosterSides(roster("HSJU"));
    expect(sides.majority[0]!.name).toBe("Jim Jordan");
    expect(sides.minority[0]!.name).toBe("Jamie Raskin");
    expect(sides.majority.map((m) => m.rank)).toEqual([...sides.majority.map((m) => m.rank)].sort((a, b) => a! - b!));
    expect(sides.majority.length + sides.minority.length).toBe(MEMBERSHIP.HSJU!.length);
    expect(sides.former).toEqual([]);
    expect(sides.noSide).toEqual([]);
  });

  it("lists ex officio members last though the roster ranks them", () => {
    const sides = rosterSides(roster("SLIN"));
    expect(sides.majority.slice(-2).map((m) => m.title)).toEqual(["ex_officio", "ex_officio"]);
    expect(sides.minority.slice(-2).map((m) => m.name)).toEqual(["Jack Reed", "Charles E. Schumer"]);
    // Senate Finance's subcommittee: the full committee's chair sits ex officio at rank 12, listed after rank 11.
    const fi10 = rosterSides(roster("SSFI10"));
    expect(fi10.majority.at(-1)!.name).toBe("Mike Crapo");
  });

  it("orders a joint committee's chambers by rank, chair before vice chair", () => {
    const sides = rosterSides(roster("JSLC"));
    expect(sides.majority.slice(0, 2).map((m) => [m.name, m.title, m.chamber])).toEqual([
      ["Bryan Steil", "chair", "house"],
      ["Mitch McConnell", "vice_chair", "senate"],
    ]);
    expect(sides.minority.map((m) => m.chamber)).toEqual(["senate", "senate", "house", "house"]);
  });

  it("marks independents who caucus as I* and labels the party", () => {
    const king = roster("SLIN").find((m) => m.bioguideId === "K000383")!;
    expect(king.affiliation).toEqual({ party: "I", caucus: "D", state: "XX" });
    expect(king.label).toBe("I*-XX");
    const unknown = rosterMembers(stintsFor(["SLIA"]).slice(0, 1), new Map(), FIRST, FIRST)[0]!;
    expect(unknown.name).toBe("M001153");
    expect(unknown.label).toBe("party not on record");
  });

  it("keeps stints that ended as former members, newest last-seen first, and dates later joins", () => {
    const stints: StintRow[] = [
      { committee_code: "hsju00", bioguide_id: "A000001", side: "majority", rank: 3, title: null, first_seen: FIRST, last_seen: "2026-12-05" },
      { committee_code: "hsju00", bioguide_id: "A000002", side: "minority", rank: 4, title: null, first_seen: FIRST, last_seen: "2026-12-09" },
      { committee_code: "hsju00", bioguide_id: "A000003", side: "majority", rank: 9, title: "Chair", first_seen: "2026-12-10", last_seen: "2026-12-20" },
      { committee_code: "hsju00", bioguide_id: "A000004", side: "majority", rank: 2, title: null, first_seen: FIRST, last_seen: "2026-12-20" },
    ];
    const members = rosterMembers(stints, new Map(), "2026-12-20", FIRST);
    const sides = rosterSides(members);
    expect(sides.majority.map((m) => [m.bioguideId, m.since])).toEqual([
      ["A000004", null],
      ["A000003", "2026-12-10"],
    ]);
    expect(sides.former.map((m) => m.bioguideId)).toEqual(["A000002", "A000001"]);
    // Nothing is running without a snapshot to compare against.
    expect(rosterMembers(stints, new Map(), null, null).some((m) => m.running)).toBe(false);
  });

  it("counts a stint seen after the snapshot day as running, so a newer stints read never empties the roster", () => {
    // The stints read is a night newer than the snapshot read: everyone was seen Dec 3, the page's
    // snapshot day is Dec 2. Nobody has left.
    const newer = rosterMembers(stintsFor(["HSJU"], FIRST, "2026-12-03"), membersFor(["HSJU"]), FIRST, FIRST);
    const sides = rosterSides(newer);
    expect(sides.former).toEqual([]);
    expect(sides.majority.length + sides.minority.length).toBe(MEMBERSHIP.HSJU!.length);
    expect(committeeLeaders(newer).chair?.member.name).toBe("Jim Jordan");
    // Last seen before the snapshot day: left.
    expect(rosterSides(rosterMembers(stintsFor(["HSJU"]), membersFor(["HSJU"]), "2026-12-03", FIRST)).former.length).toBe(MEMBERSHIP.HSJU!.length);
  });

  it("groups stints by committee", () => {
    const by = rostersByCode(stintsFor(["HSJU", "HSJU08"]), membersFor(["HSJU", "HSJU08"]), FIRST, FIRST);
    expect([...by.keys()]).toEqual(["hsju00", "hsju08"]);
    expect(by.get("hsju08")!.length).toBe(MEMBERSHIP.HSJU08!.length);
  });

  it("compares by rank, then title, then name", () => {
    const [a, b] = roster("JSLC");
    expect(compareRoster(a!, b!)).toBeGreaterThan(0); // McConnell (vice chair) after Steil (chair), both rank 1
  });
});

describe("party split", () => {
  it("counts an independent who caucuses with their caucus, starred, and leaves out ex officio members", () => {
    const split = partySplit(roster("SLIN"));
    expect(split).toEqual([
      { caucus: "D", n: 8, independents: 1 },
      { caucus: "R", n: 9, independents: 0 },
    ]);
    expect(countText(split)).toBe("Democrats* 8 · Republicans 9");
  });

  it("counts Kiley with the Republicans", () => {
    const split = partySplit(roster("HSED14"));
    expect(split.find((g) => g.caucus === "R")!.independents).toBe(1);
  });

  it("makes an independent with no caucus their own group, and members with no party last", () => {
    const stints = stintsFor(["SLIA"]);
    const members = membersFor(["SLIA"]);
    members.set("S001194", { ...members.get("S001194")!, terms: [{ chamber: "senate", state: "HI", party: "Independent", caucus: null, start_date: "2025-01-03", end_date: null }] });
    members.delete("L000570");
    const split = partySplit(rosterMembers(stints, members, FIRST, FIRST));
    expect(split.map((g) => [g.caucus, g.n])).toEqual([
      ["D", 3],
      ["R", 5],
      ["I", 1],
      ["?", 1],
    ]);
    expect(countText(split)).toContain("Party not on record 1");
  });

  it("counts only running members", () => {
    expect(partySplit(rosterMembers(stintsFor(["SLIA"]), membersFor(["SLIA"]), "2026-12-03", FIRST))).toEqual([]);
  });
});

describe("leaders", () => {
  it("takes the chair and the ranking member", () => {
    const l = committeeLeaders(roster("HSJU"));
    expect([l.chair?.member.name, l.chair?.label, l.ranking?.member.name, l.ranking?.label]).toEqual(["Jim Jordan", "Chair", "Jamie Raskin", "Ranking Member"]);
  });

  it("takes the minority's vice chair where there's no ranking member", () => {
    const l = committeeLeaders(roster("SLIA"));
    expect([l.chair?.member.name, l.ranking?.member.name, l.ranking?.label]).toEqual(["Lisa Murkowski", "Brian Schatz", "Vice Chair"]);
    expect(committeeLeaders(roster("SLIN")).ranking?.member.name).toBe("Mark R. Warner");
  });

  it("doesn't take a joint committee's majority vice chair as the minority's lead", () => {
    const l = committeeLeaders(roster("JSLC"));
    expect(l.chair?.member.name).toBe("Bryan Steil");
    expect(l.ranking).toBeNull();
  });

  it("falls back to a co-chair, and prefers the majority's chair when two are named", () => {
    const base = { committee_code: "jcse00", first_seen: FIRST, last_seen: FIRST, rank: 1 };
    const co = rosterMembers([{ ...base, bioguide_id: "A000001", side: "majority", title: "Cochairman" }], new Map(), FIRST, FIRST);
    expect(committeeLeaders(co).chair?.label).toBe("Co-Chair");
    const two = rosterMembers(
      [
        { ...base, bioguide_id: "A000001", side: "minority", title: "Chair" },
        { ...base, bioguide_id: "A000002", side: "majority", title: "Chair" },
      ],
      new Map(),
      FIRST,
      FIRST,
    );
    expect(committeeLeaders(two).chair?.member.bioguideId).toBe("A000002");
  });

  it("ignores stints that ended", () => {
    expect(committeeLeaders(roster("HSJU", "2026-12-09"))).toEqual({ chair: null, ranking: null });
  });
});

describe("bill counts", () => {
  const counts: BillCounts = {
    congress: 119,
    committee_code: "hsju00",
    bills: 410,
    referred: 400,
    hearings: 3,
    markup: 40,
    reported: 30,
    discharged: 12,
    other_activity: 1,
    referred_reported: 33,
    referred_passed_chamber: 21,
    referred_became_law: 2,
    latest_activity: "2026-11-30",
  };

  it("gives how far the referred bills got, as shares of the referred", () => {
    const f = billFunnel(counts, 0);
    expect([f.known, f.unknown]).toEqual([400, 0]);
    expect(f.steps.map((x) => [x.n, percentText(x.share)])).toEqual([
      [33, "8%"],
      [21, "5%"],
      [2, "<1%"],
    ]);
    expect(billFunnel({ referred: 0, referred_reported: 0, referred_passed_chamber: 0, referred_became_law: 0 }, 0).steps.map((x) => x.share)).toEqual([null, null, null]);
    expect(percentText(null)).toBe("–");
    expect(percentText(1)).toBe("100%");
  });

  it("leaves bills with no stage yet out of the funnel's base instead of counting them as stuck", () => {
    // Live, Dec 2: most bills were stored before stages were derived (status_stage null), and the
    // view counts them in none of the steps. 400 referred, 360 with no stage: the shares are of 40.
    const f = billFunnel(counts, 360);
    expect([f.known, f.unknown]).toEqual([40, 360]);
    expect(f.steps.map((x) => percentText(x.share))).toEqual(["83%", "53%", "5%"]);
    // None known: no shares at all.
    expect(billFunnel(counts, 400).steps.map((x) => x.share)).toEqual([null, null, null]);
    // A count above the referred (the two views read a moment apart) is held to it.
    expect(billFunnel(counts, 999)).toMatchObject({ known: 0, unknown: 400 });
  });

  it("sums subcommittees' counts", () => {
    expect(sumCounts([counts, { ...counts, referred: 1, hearings: 2 }])).toEqual({ referred: 401, hearings: 5, markup: 80, reported: 60, discharged: 24, other_activity: 2 });
    expect(sumCounts([])).toEqual({ referred: 0, hearings: 0, markup: 0, reported: 0, discharged: 0, other_activity: 0 });
  });
});

describe("activities", () => {
  it("sorts every stored activity the way the counts view does", () => {
    // The live activities (Dec 2): every one has a kind, and "Unknown" is other activity.
    expect(
      ["Referred to", "Markup by", "Reported by", "Discharged from", "Hearings by (subcommittee)", "Unknown", "Hearings by (full committee)", "Reported original measure"].map(
        activityKind,
      ),
    ).toEqual(["referred", "markup", "reported", "discharged", "hearings", "other", "hearings", "reported"]);
    expect(activityKind("Referred To")).toBe("other"); // the view matches exactly
    expect(activityLabel("Unknown")).toBe("Other activity");
    expect(activityLabel("Hearings by (subcommittee)")).toBe("Hearings by (subcommittee)");
    expect(activityLabel("Reported By")).toBe("Reported by");
  });

  it("lists bills once, newest matching activity first", () => {
    const rows: CommitteeActivity[] = [
      { bill_id: "119-hr-30", activity: "Referred to", activity_date: "2025-01-03" },
      { bill_id: "119-hr-30", activity: "Markup by", activity_date: "2025-03-01" },
      { bill_id: "119-hr-30", activity: "Markup by", activity_date: "2025-03-01" },
      { bill_id: "119-hr-31", activity: "Referred to", activity_date: "2025-01-03" },
      { bill_id: "119-hr-9", activity: "Referred to", activity_date: "2025-02-01" },
      { bill_id: "119-s-5", activity: "Unknown", activity_date: "2025-01-04" },
    ];
    expect(committeeBills(rows, "all").map((b) => b.billId)).toEqual(["119-hr-30", "119-hr-9", "119-s-5", "119-hr-31"]);
    expect(committeeBills(rows, "all")[0]!.activities).toEqual([
      { activity: "Markup by", date: "2025-03-01" },
      { activity: "Referred to", date: "2025-01-03" },
    ]);
    // Filtered: dated by the newest activity of that kind.
    expect(committeeBills(rows, "referred").map((b) => [b.billId, b.latest])).toEqual([
      ["119-hr-9", "2025-02-01"],
      ["119-hr-31", "2025-01-03"],
      ["119-hr-30", "2025-01-03"],
    ]);
    expect(committeeBills(rows, "other").map((b) => b.billId)).toEqual(["119-s-5"]);
    expect(committeeBills(rows, "discharged")).toEqual([]);
  });
});

describe("committee page addresses", () => {
  it("falls back to defaults for unknown, malformed or repeated values", () => {
    expect(committeePageState({}, 119)).toEqual({ congress: 119, activity: "all", page: 1 });
    expect(committeePageState({ activity: "markup", page: "3" }, 119)).toEqual({ congress: 119, activity: "markup", page: 3 });
    for (const bad of [
      { activity: "constructor" },
      { activity: "toString" },
      { activity: ["markup", "reported"] },
      { page: "0" },
      { page: "-2" },
      { page: "1e3" },
      { page: "99999" },
      { page: ["2", "3"] },
      { page: "2.5" },
    ]) {
      const s = committeePageState(bad, 119);
      expect(s.activity, JSON.stringify(bad)).toBe("all");
      expect(s.page, JSON.stringify(bad)).toBe(1);
    }
    expect(committeePageState({ page: "9999" }, 119).page).toBe(1000);
    expect(isActivityFilter("__proto__")).toBe(false);
  });

  it("leaves defaults out, and goes back to page 1 on any other change", () => {
    const s = { congress: 119, activity: "markup" as const, page: 4 };
    expect(committeeHref("hsju00", { congress: 119 }, 119)).toBe("/committees/hsju00");
    expect(committeeHref("hsju00", s, 119)).toBe("/committees/hsju00?activity=markup&page=4");
    expect(committeeHref("hsju00", s, 119, { page: 5 })).toBe("/committees/hsju00?activity=markup&page=5");
    expect(committeeHref("hsju00", s, 119, { activity: "all" })).toBe("/committees/hsju00");
    expect(committeeHref("hsju00", s, 120)).toBe("/committees/hsju00?congress=119&activity=markup&page=4");
    expect(committeesHref(119, 119)).toBe("/committees");
    expect(committeesHref(119, 120)).toBe("/committees?congress=119");
  });

  it("builds a best-effort Congress.gov address", () => {
    expect(congressGovCommitteeUrl("house", "hsju00", "Judiciary Committee")).toBe("https://www.congress.gov/committee/house-judiciary/hsju00");
    expect(congressGovCommitteeUrl("senate", "ssfi10", "Finance Committee")).toBe("https://www.congress.gov/committee/senate-finance/ssfi10");
    expect(congressGovCommitteeUrl("house", "hsag00", "Agriculture, Nutrition & Forestry")).toBe("https://www.congress.gov/committee/house-agriculture-nutrition-and-forestry/hsag00");
  });
});

describe("the committee list", () => {
  const row = (code: string, name: string, chamber: "house" | "senate" | "joint", parent_code: string | null) => ({ congress: 119, code, name, chamber, type: null, parent_code });

  it("puts subcommittees under their committee, by name, using the stored parent", () => {
    const tree = committeeTree([
      row("hsju08", "Crime", "house", "hsju00"),
      row("hsju00", "Judiciary Committee", "house", null),
      row("hlqj00", "Select Subcommittee on the Weaponization", "house", "hsju00"),
      row("hsag00", "Agriculture Committee", "house", null),
      row("ssfi10", "Orphan subcommittee", "senate", "ssfi00"),
      row("jslc00", "Joint Committee on the Library", "joint", null),
    ]);
    expect(tree.house.map((n) => [n.committee.code, n.subcommittees.map((x) => x.code)])).toEqual([
      ["hsag00", []],
      ["hsju00", ["hsju08", "hlqj00"]],
    ]);
    // A subcommittee whose committee isn't listed stands alone.
    expect(tree.senate.map((n) => n.committee.code)).toEqual(["ssfi10"]);
    expect(tree.joint.map((n) => n.committee.code)).toEqual(["jslc00"]);
  });
});

describe("bill page committee names", () => {
  it("takes names and parents from the committee tables", () => {
    const rows = [
      { committee_code: "hsju00", activity: "Referred to", activity_date: "2025-01-03" },
      { committee_code: "hlqj00", activity: "Hearings by (subcommittee)", activity_date: "2025-02-03" },
      { committee_code: "hsju08", activity: "Markup by", activity_date: "2025-02-04" },
    ];
    const names = new Map<string, string | { name: string; parent: string | null }>([
      ["hsju00", { name: "Judiciary Committee", parent: null }],
      ["hlqj00", { name: "Select Subcommittee", parent: "hsju00" }],
    ]);
    expect(groupCommittees(rows, names).map((g) => [g.code, g.name, g.parent])).toEqual([
      ["hsju00", "Judiciary Committee", null],
      ["hlqj00", "Select Subcommittee", "hsju00"],
      ["hsju08", null, "hsju00"],
    ]);
  });
});

/**
 * The Congress's committees as committee_congresses holds them, from congress-legislators'
 * committees file (the probe's): the sync's codes (two House select bodies are coded hl), the
 * parent from the nesting.
 */
const COMMITTEES_FILE = JSON.parse(
  readFileSync(new URL("../../../packages/sync/test/fixtures/committees/congress-legislators-committees-current.json", import.meta.url), "utf8"),
) as { type: "house" | "senate" | "joint"; name: string; thomas_id: string; subcommittees?: { name: string; thomas_id: string }[] }[];
const HL: Record<string, string> = { HSZS: "HLZS", HSQJ: "HLQJ" };
const CONGRESS_ROWS: CommitteeCongressRow[] = COMMITTEES_FILE.flatMap((c) => {
  const top = (HL[c.thomas_id] ?? c.thomas_id).toLowerCase();
  const code = `${top}00`;
  return [
    { congress: 119, code, chamber: c.type, name: c.name, type: "Standing", parent_code: null },
    ...(c.subcommittees ?? []).map((sc) => ({ congress: 119, code: `${top}${sc.thomas_id}`, chamber: c.type, name: sc.name, type: "Subcommittee", parent_code: code })),
  ];
});

/** One member's stints, from every roster that names them. */
function memberStints(bioguide: string, firstSeen = FIRST, lastSeen = FIRST): StintRow[] {
  return stintsFor(Object.keys(MEMBERSHIP).filter((k) => MEMBERSHIP[k]!.some((e) => e.bioguide === bioguide))).filter((s) => s.bioguide_id === bioguide)
    .map((s) => ({ ...s, committee_code: s.committee_code.replace(/^hszs/, "hlzs").replace(/^hsqj/, "hlqj"), first_seen: firstSeen, last_seen: lastSeen }));
}

describe("a member's seats", () => {
  it("groups subcommittees under their committee, leaders first and ex officio seats last", () => {
    // Wicker: chairs Armed Services and sits ex officio on its seven subcommittees; co-chairs the
    // Helsinki Commission (joint); ex officio on Intelligence.
    const seats = memberSeats(memberStints("W000437"), CONGRESS_ROWS, FIRST, FIRST);
    expect(seats.former).toEqual([]);
    expect(seats.current.map((g) => [g.code, g.seat?.title ?? null])).toEqual([
      ["ssas00", "chair"],
      ["sscm00", null],
      ["ssev00", null],
      ["ssra00", null],
      ["slin00", "ex_officio"],
      ["jcse00", "co_chair"],
    ]);
    const armed = seats.current[0]!;
    expect(armed.subcommittees).toHaveLength(7);
    expect(armed.subcommittees.every((s) => s.title === "ex_officio" && s.parent?.code === "ssas00")).toBe(true);
    // Within a committee, by name.
    const names = armed.subcommittees.map((s) => s.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(seats.current.find((g) => g.code === "sscm00")!.subcommittees.map((s) => s.code)).toEqual(["sscm36", "sscm38", "sscm34"].sort((a, b) =>
      CONGRESS_ROWS.find((r) => r.code === a)!.name.localeCompare(CONGRESS_ROWS.find((r) => r.code === b)!.name),
    ));
  });

  it("puts a subcommittee seat under its committee even without a seat on the committee (hlqj00 under hsju00)", () => {
    const stints: StintRow[] = [
      { committee_code: "hlqj00", bioguide_id: "L000583", side: "majority", rank: 2, title: null, first_seen: FIRST, last_seen: FIRST },
      { committee_code: "hsii00", bioguide_id: "L000583", side: "majority", rank: 5, title: null, first_seen: FIRST, last_seen: FIRST },
    ];
    const rows: CommitteeCongressRow[] = [
      { congress: 119, code: "hsju00", chamber: "house", name: "Judiciary Committee", type: "Standing", parent_code: null },
      { congress: 119, code: "hlqj00", chamber: "house", name: "Select Subcommittee on January 6", type: "Subcommittee", parent_code: "hsju00" },
      { congress: 119, code: "hsii00", chamber: "house", name: "Natural Resources Committee", type: "Standing", parent_code: null },
    ];
    const seats = memberSeats(stints, rows, FIRST, FIRST);
    expect(seats.current.map((g) => [g.code, g.seat ? "seat" : "none", g.subcommittees.map((s) => s.code)])).toEqual([
      ["hsii00", "seat", []],
      ["hsju00", "none", ["hlqj00"]],
    ]);
  });

  it("lists ended stints apart, newest first, and a rejoined committee once among the current", () => {
    const later = "2026-12-20";
    const stints: StintRow[] = [
      { committee_code: "hsba00", bioguide_id: "K000397", side: "majority", rank: 17, title: null, first_seen: FIRST, last_seen: later },
      { committee_code: "hsba10", bioguide_id: "K000397", side: "majority", rank: 7, title: null, first_seen: FIRST, last_seen: "2026-12-05" },
      { committee_code: "hsfa05", bioguide_id: "K000397", side: "majority", rank: 1, title: "chair", first_seen: FIRST, last_seen: "2026-12-10" },
      { committee_code: "hsfa05", bioguide_id: "K000397", side: "majority", rank: 2, title: null, first_seen: "2026-12-15", last_seen: later },
      { committee_code: "hsfa00", bioguide_id: "K000397", side: "majority", rank: 10, title: null, first_seen: FIRST, last_seen: later },
    ];
    const seats = memberSeats(stints, CONGRESS_ROWS, later, FIRST);
    expect(seats.current.map((g) => g.code)).toEqual(["hsba00", "hsfa00"].sort((a, b) =>
      CONGRESS_ROWS.find((r) => r.code === a)!.name.localeCompare(CONGRESS_ROWS.find((r) => r.code === b)!.name),
    ));
    const fa = seats.current.find((g) => g.code === "hsfa00")!;
    expect(fa.subcommittees.map((s) => [s.code, s.rank, s.since])).toEqual([["hsfa05", 2, "2026-12-15"]]);
    expect(seats.current.find((g) => g.code === "hsba00")!.subcommittees).toEqual([]);
    expect(seats.former.map((s) => [s.code, s.lastSeen, s.parent?.code])).toEqual([
      ["hsfa05", "2026-12-10", "hsfa00"],
      ["hsba10", "2026-12-05", "hsba00"],
    ]);
  });

  it("counts stints seen after the snapshot day as running (a newer stints read than snapshot read)", () => {
    // The snapshot read is cached at Dec 2; the stints read, a night newer, has last_seen Dec 3.
    const newer = memberSeats(memberStints("K000383", FIRST, "2026-12-03"), CONGRESS_ROWS, FIRST, FIRST);
    expect(newer.former).toEqual([]);
    expect(newer.current.map((g) => g.code).sort()).toEqual(["slin00", "ssas00", "sseg00", "ssva00"]);
    // A stints read older than the snapshot day can't be served (the day is in its address); if it
    // were, every seat would read as ended.
    const older = memberSeats(memberStints("K000383", FIRST, FIRST), CONGRESS_ROWS, "2026-12-03", FIRST);
    expect(older.current).toEqual([]);
    expect(older.former).toHaveLength(10);
  });

  it("knows none before the first roster", () => {
    expect(memberSeats(memberStints("K000383"), CONGRESS_ROWS, null, null)).toEqual({ current: [], former: expect.any(Array) });
  });

  it("names a code the Congress doesn't list by its code", () => {
    const seats = memberSeats([{ committee_code: "hszz00", bioguide_id: "X", side: null, rank: null, title: null, first_seen: FIRST, last_seen: FIRST }], [], FIRST, FIRST);
    expect(seats.current[0]).toMatchObject({ code: "hszz00", name: "HSZZ00", listed: false, chamber: null });
  });
});

describe("a seat in words", () => {
  it("gives the title, side and rank, leaving out a leader's rank 1 and an ex officio seat's rank", () => {
    expect(seatText({ side: "majority", rank: 1, title: "chair", chamber: "senate" })).toBe("Chair, majority side");
    expect(seatText({ side: "minority", rank: 1, title: "ranking_member", chamber: "senate" })).toBe("Ranking Member, minority side");
    expect(seatText({ side: "majority", rank: 3, title: null, chamber: "house" })).toBe("Majority side, rank 3");
    expect(seatText({ side: "majority", rank: 8, title: "ex_officio", chamber: "senate" })).toBe("Ex officio, majority side");
    expect(seatText({ side: "majority", rank: 2, title: "vice_chair", chamber: "senate" })).toBe("Vice Chair, majority side, rank 2");
    expect(seatText({ side: null, rank: null, title: null, chamber: null })).toBe("No side or rank listed");
  });

  it("says whose rank it is on a joint committee", () => {
    expect(seatText({ side: "majority", rank: 2, title: null, chamber: "joint" }, "house")).toBe("Majority side, rank 2 among House members");
    expect(seatText({ side: "minority", rank: 3, title: null, chamber: "joint" }, "senate")).toBe("Minority side, rank 3 among senators");
    expect(seatText({ side: "majority", rank: 1, title: "co_chair", chamber: "joint" }, "senate")).toBe("Co-Chair, majority side");
  });
});

describe("why a member has no seats", () => {
  const term = (start_date: string, end_date: string | null, chamber = "house") => ({ chamber, start_date, end_date });
  it("tells a member not in the Congress (Gaetz left in the 118th)", () => {
    expect(noSeatsReason([term("2023-01-03", "2024-11-13")], 119, FIRST)).toEqual({ kind: "not_in_congress" });
  });
  it("tells one who left before the first roster", () => {
    expect(noSeatsReason([term("2025-01-03", "2025-03-31")], 119, FIRST)).toEqual({ kind: "left_before_records", chamber: "house", ended: "2025-03-31" });
  });
  it("tells a member who took office during the Congress", () => {
    expect(noSeatsReason([term("2026-09-02", "2027-01-03")], 119, FIRST)).toEqual({ kind: "new_member", chamber: "house", started: "2026-09-02" });
  });
  it("tells one there throughout (the Speaker), even across a move between chambers", () => {
    expect(noSeatsReason([term("2023-01-03", "2025-01-03"), term("2025-01-03", "2027-01-03")], 119, FIRST)).toEqual({ kind: "none", chamber: "house" });
    expect(noSeatsReason([term("2025-01-03", "2025-06-01"), term("2025-06-02", null, "senate")], 119, FIRST)).toEqual({ kind: "none", chamber: "senate" });
  });
});

describe("the list's rosters", () => {
  it("keeps only running members, and drops a roster nobody is on now", () => {
    const r = rostersByCode(stintsFor(["HSJU", "SLIA"]), membersFor(["HSJU", "SLIA"]), FIRST, FIRST);
    const ended = rostersByCode(stintsFor(["SLIA"], FIRST, FIRST), membersFor(["SLIA"]), "2026-12-03", FIRST);
    expect(runningRosters(r).get("hsju00")).toHaveLength(MEMBERSHIP.HSJU!.length);
    expect(runningRosters(ended).size).toBe(0);
  });
});

// Type check only: the synthetic records are member records.
const _check: MemberRecord = membersFor(["SLIA"]).get("M001153")!;
void _check;

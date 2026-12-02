import { describe, expect, it } from "vitest";
import { mergeCommittees } from "../src/committees/names.js";
import type { CongressGovCommittee, LegislatorsCommittee } from "../src/committees/parse.js";
import { changeoverDay, decideRoster, dedupeRoster, gateCutoff, NEW_CONGRESS_DAYS, planStints, utcDay, type RosterRow, type StoredStint } from "../src/committees/stints.js";

const row = (committeeCode: string, bioguideId: string, extra: Partial<RosterRow> = {}): RosterRow => ({
  committeeCode,
  bioguideId,
  side: "majority",
  rank: 1,
  title: null,
  ...extra,
});
const stint = (r: RosterRow, firstSeen: string, lastSeen: string): StoredStint => ({ ...r, firstSeen, lastSeen });

describe("planStints", () => {
  it("starts every stint on the first roster", () => {
    const plan = planStints({ running: [], roster: [row("zzju00", "A"), row("zzju01", "B")], today: "2026-12-03", openDay: null, previousDay: null });
    expect(plan.insert).toHaveLength(2);
    expect(plan.extend).toEqual([]);
    expect([...plan.changedCommittees]).toEqual(["zzju00", "zzju01"]);
    expect([...plan.changedMembers]).toEqual(["A", "B"]);
  });

  it("moves an unchanged roster's last_seen to today and reports no change", () => {
    const roster = [row("zzju00", "A"), row("zzju00", "B", { side: "minority", title: "ranking_member" })];
    const plan = planStints({ running: roster.map((r) => stint(r, "2026-12-01", "2026-12-02")), roster, today: "2026-12-03", openDay: "2026-12-02", previousDay: "2026-12-02" });
    expect(plan.extend.map((e) => [e.bioguideId, e.firstSeen])).toEqual([["A", "2026-12-01"], ["B", "2026-12-01"]]);
    expect(plan.insert).toEqual([]);
    expect(plan.ended).toEqual([]);
    expect(plan.changed).toEqual([]);
    expect(plan.changedCommittees.size + plan.changedMembers.size).toBe(0);
  });

  it("keeps the stint of a member who stays, ends one who leaves, starts one who joins", () => {
    const stays = row("zzju00", "A");
    const leaves = row("zzju00", "B");
    const plan = planStints({
      running: [stint(stays, "2026-12-01", "2026-12-02"), stint(leaves, "2026-12-01", "2026-12-02")],
      roster: [stays, row("zzju00", "C")],
      today: "2026-12-03",
      openDay: "2026-12-02",
      previousDay: "2026-12-02",
    });
    expect(plan.extend.map((e) => e.bioguideId)).toEqual(["A"]);
    expect(plan.insert.map((e) => e.bioguideId)).toEqual(["C"]);
    expect(plan.ended.map((e) => [e.bioguideId, e.lastSeen])).toEqual([["B", "2026-12-02"]]);
    expect(plan.revert).toEqual([]); // the stint keeps the last day it was seen; nothing to write
    expect(plan.remove).toEqual([]);
    expect([...plan.changedMembers].sort()).toEqual(["B", "C"]);
  });

  it("gives a member who comes back a new stint (the old one isn't running)", () => {
    const plan = planStints({ running: [], roster: [row("zzju00", "B")], today: "2026-12-09", openDay: "2026-12-08", previousDay: "2026-12-08" });
    expect(plan.insert.map((e) => e.bioguideId)).toEqual(["B"]);
  });

  it("keeps the stint through a change of rank, side or title, as last seen, and reports it", () => {
    const before = row("zzju00", "A", { rank: 2, title: null });
    const after = row("zzju00", "A", { rank: 1, title: "chair" });
    const plan = planStints({ running: [stint(before, "2026-12-01", "2026-12-02")], roster: [after], today: "2026-12-03", openDay: "2026-12-02", previousDay: "2026-12-02" });
    expect(plan.insert).toEqual([]);
    expect(plan.extend).toEqual([{ ...after, firstSeen: "2026-12-01" }]);
    expect(plan.changed).toEqual([{ ...after, firstSeen: "2026-12-01", before: { side: "majority", rank: 2, title: null } }]);
    expect([...plan.changedCommittees]).toEqual(["zzju00"]);
  });

  it("on a second run the same day, undoes what the first run did with stints no longer listed", () => {
    // The first run today (Dec 3) saw A (since Dec 1) and newcomer N but not B (seen Dec 2); the
    // second sees neither A nor N, and sees B again.
    const plan = planStints({
      running: [stint(row("zzju00", "A"), "2026-12-01", "2026-12-03"), stint(row("zzju00", "N"), "2026-12-03", "2026-12-03"), stint(row("zzju00", "K"), "2026-12-01", "2026-12-03")],
      endedToday: [stint(row("zzju00", "B", { rank: 3 }), "2026-12-02", "2026-12-02")],
      roster: [row("zzju00", "K"), row("zzju00", "B", { rank: 2 })],
      today: "2026-12-03",
      openDay: "2026-12-03",
      previousDay: "2026-12-02",
    });
    expect(plan.revert).toEqual([{ committeeCode: "zzju00", bioguideId: "A", firstSeen: "2026-12-01", lastSeen: "2026-12-02" }]);
    expect(plan.remove).toEqual([{ committeeCode: "zzju00", bioguideId: "N", firstSeen: "2026-12-03" }]);
    // B's stint from Dec 2 carries on to today (one stint, Dec 2..Dec 3), not a second one from today.
    expect(plan.extend.map((e) => [e.bioguideId, e.firstSeen, e.rank])).toEqual([["K", "2026-12-01", 1], ["B", "2026-12-02", 2]]);
    expect(plan.insert).toEqual([]);
    expect(plan.resumed.map((e) => [e.bioguideId, e.firstSeen])).toEqual([["B", "2026-12-02"]]);
    expect(plan.changed.map((e) => [e.bioguideId, e.before.rank])).toEqual([["B", 3]]);
    expect([...plan.changedMembers].sort()).toEqual(["A", "B", "N"]);
  });

  it("on a second run the same day, keeps an ended stint ended when the roster still leaves it out, and ignores the stints of the day before on a first run", () => {
    const b = stint(row("zzju00", "B"), "2026-12-02", "2026-12-02");
    const again = planStints({ running: [], endedToday: [b], roster: [row("zzju00", "K")], today: "2026-12-03", openDay: "2026-12-03", previousDay: "2026-12-02" });
    expect(again.extend).toEqual([]);
    expect(again.insert.map((e) => e.bioguideId)).toEqual(["K"]);
    expect(again.ended).toEqual([]);
    expect(again.resumed).toEqual([]);
    // A first run today: endedToday has no meaning and B starts a new stint, as before.
    const first = planStints({ running: [], endedToday: [b], roster: [row("zzju00", "B")], today: "2026-12-04", openDay: "2026-12-03", previousDay: "2026-12-03" });
    expect(first.insert.map((e) => e.bioguideId)).toEqual(["B"]);
    expect(first.resumed).toEqual([]);
    // A member split into two stints by a run before this fix: the running one carries on.
    const split = planStints({
      running: [stint(row("zzju00", "B"), "2026-12-03", "2026-12-03")],
      endedToday: [b],
      roster: [row("zzju00", "B")],
      today: "2026-12-03",
      openDay: "2026-12-03",
      previousDay: "2026-12-02",
    });
    expect(split.extend.map((e) => e.firstSeen)).toEqual(["2026-12-03"]);
    expect(split.resumed).toEqual([]);
    expect(() => planStints({ running: [], endedToday: [stint(row("zzju00", "B"), "2026-12-01", "2026-12-01")], roster: [], today: "2026-12-03", openDay: "2026-12-03", previousDay: "2026-12-02" })).toThrow(/previous roster/);
  });

  it("refuses state it can't explain", () => {
    const a = row("zzju00", "A");
    expect(() => planStints({ running: [stint(a, "2026-12-01", "2026-12-01")], roster: [], today: "2026-12-03", openDay: "2026-12-02", previousDay: "2026-12-02" })).toThrow(/isn't running/);
    expect(() => planStints({ running: [stint(a, "2026-12-01", "2026-12-02"), stint(a, "2026-11-01", "2026-12-02")], roster: [], today: "2026-12-03", openDay: "2026-12-02", previousDay: "2026-12-02" })).toThrow(/two running stints/);
    expect(() => planStints({ running: [], roster: [], today: "2026-12-03", openDay: "2026-12-04", previousDay: null })).toThrow(/after today/);
  });

  it("keeps one entry per committee and member", () => {
    const { rows, duplicates } = dedupeRoster([row("zzju00", "A", { rank: 1 }), row("zzju00", "A", { rank: 5 }), row("zzju01", "A")]);
    expect(rows.map((r) => [r.committeeCode, r.rank])).toEqual([["zzju00", 1], ["zzju01", 1]]);
    expect(duplicates).toBe(1);
  });
});

describe("decideRoster: the new-Congress gate", () => {
  const base = { congress: 120, today: "2027-01-05", hasOwnSnapshot: false, hasEarlierSnapshot: true, rosterMembers: 540, notServing: [] as string[], endedAtChangeover: [] as string[] };
  /** A stale file: it still names two members who left with the 119th (their last terms ended Jan 3, 2027). */
  const stale = { ...base, notServing: ["A000001", "B000002"], endedAtChangeover: ["A000001", "B000002"] };

  it("holds a new Congress's first roster while the file names members who left at the changeover", () => {
    expect(decideRoster(stale)).toEqual({ write: false, reason: "roster_not_published", notServing: 2, notServingIds: ["A000001", "B000002"] });
    expect(decideRoster({ ...stale, today: "2027-02-28" }).write).toBe(false);
    expect(decideRoster(base)).toEqual({ write: true, gated: true });
  });

  it("isn't held by members not serving for another reason: they're skipped and counted", () => {
    // C000003 died in office; D000004's records haven't caught up. Neither ended a term on Jan 3.
    expect(decideRoster({ ...base, notServing: ["C000003", "D000004"] })).toEqual({ write: true, gated: true });
    // Only the members who left at the changeover hold it, and only they are listed.
    expect(decideRoster({ ...base, notServing: ["A000001", "C000003"], endedAtChangeover: ["A000001"] })).toMatchObject({ write: false, notServing: 1, notServingIds: ["A000001"] });
  });

  it("stops holding on the cutoff day, March 1, and says so", () => {
    expect(gateCutoff(120)).toBe("2027-03-01");
    expect(changeoverDay(120)).toBe("2027-01-03");
    expect(decideRoster({ ...stale, today: "2027-03-01" })).toEqual({ write: true, gated: false, cutoffPassed: true });
    expect(decideRoster({ ...stale, today: "2027-04-15" })).toEqual({ write: true, gated: false, cutoffPassed: true });
    // The cutoff can be set; a roster that passes the gate never carries the warning.
    expect(decideRoster({ ...stale, today: "2027-02-10", cutoff: "2027-02-10" })).toMatchObject({ cutoffPassed: true });
    expect(decideRoster({ ...base, today: "2027-03-02" })).toEqual({ write: true, gated: true });
  });

  it("doesn't hold later rosters of a Congress; members not serving are left out instead", () => {
    expect(decideRoster({ ...stale, hasOwnSnapshot: true })).toEqual({ write: true, gated: false });
  });

  it("holds a first load early in a Congress, but not the first load late in one", () => {
    const firstEver = { ...stale, hasEarlierSnapshot: false };
    expect(decideRoster({ ...firstEver, today: "2027-02-01" }).write).toBe(false);
    expect(decideRoster({ ...firstEver, congress: 119, today: "2026-12-03", endedAtChangeover: [] })).toEqual({ write: true, gated: false });
    expect(NEW_CONGRESS_DAYS).toBe(90);
  });

  it("writes nothing from an empty roster", () => {
    expect(decideRoster({ ...base, hasOwnSnapshot: true, rosterMembers: 0 })).toMatchObject({ write: false, reason: "empty_roster" });
  });

  it("dates a run by its UTC day, as the Congress switch does", () => {
    expect(utcDay(new Date("2027-01-03T08:17:00Z"))).toBe("2027-01-03");
    expect(utcDay(new Date("2027-01-02T23:59:59Z"))).toBe("2027-01-02");
  });
});

describe("mergeCommittees: which name a committee gets", () => {
  const cg = (code: string, name: string, parentCode: string | null = null): CongressGovCommittee => ({ code, chamber: "house", name, type: parentCode ? "Subcommittee" : "Standing", parentCode, listed: true });
  const leg = (code: string, name: string, parentCode: string | null = null): LegislatorsCommittee => ({ code, chamber: "house", name, parentCode, url: `https://example.test/${code}`, jurisdiction: null });

  it("prefers Congress.gov's name, falls back to congress-legislators', and lists what only one source has", () => {
    const merged = mergeCommittees([cg("zzju00", "Judiciary Committee"), cg("zzag00", "Agriculture Committee")], [leg("zzju00", "House Committee on the Judiciary"), leg("zzju01", "Courts", "zzju00")]);
    expect(merged.records.map((r) => [r.code, r.name, r.nameSource, r.parentCode, r.url])).toEqual([
      ["zzag00", "Agriculture Committee", "congress_gov", null, null],
      ["zzju00", "Judiciary Committee", "congress_gov", null, "https://example.test/zzju00"],
      ["zzju01", "Courts", "congress_legislators", "zzju00", "https://example.test/zzju01"],
    ]);
    expect(merged.onlyInCongressGov).toEqual(["zzag00"]);
    expect(merged.onlyInLegislators).toEqual(["zzju01"]);
  });

  it("uses Congress.gov alone when congress-legislators isn't trusted for the Congress", () => {
    const merged = mergeCommittees([cg("zzju00", "Judiciary Committee")], null);
    expect(merged.records.map((r) => r.code)).toEqual(["zzju00"]);
    expect(merged.onlyInCongressGov).toEqual([]);
  });

  it("leaves out a parent neither source has, and keeps the first of a code listed twice", () => {
    const merged = mergeCommittees([cg("zzju01", "Courts", "zzju00"), cg("zzju01", "Second copy")], []);
    expect(merged.records).toHaveLength(1);
    expect(merged.records[0]).toMatchObject({ name: "Courts", parentCode: null });
    expect(merged.parentsDropped).toEqual(["zzju01"]);
  });
});

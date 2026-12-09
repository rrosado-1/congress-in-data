import { describe, expect, it } from "vitest";
import { agreementText, similarityBlocks, similarLabel, stateIn, type SimilarityRow, type SimilarMember } from "../lib/member-similarity";

const row = (over: Partial<SimilarityRow> & Pick<SimilarityRow, "other_bioguide_id" | "list" | "rank">): SimilarityRow => ({
  congress: 119,
  chamber: "house",
  bioguide_id: "A000001",
  nomination: false,
  other_party: "D",
  other_caucus: "D",
  other_independent: false,
  shared_votes: 400,
  agreed_votes: 390,
  compared: 430,
  ...over,
});

const term = (chamber: "house" | "senate", state: string, start_date: string, end_date: string | null) => ({ chamber, state, start_date, end_date });

const others = new Map<string, SimilarMember>([
  ["B000001", { bioguide_id: "B000001", full_name: "Bea One", terms: [term("house", "NY", "2025-01-03", "2027-01-03")] }],
  ["B000002", { bioguide_id: "B000002", full_name: "Bo Two", terms: [term("house", "TX", "2023-01-03", "2025-01-03"), term("house", "OH", "2025-01-03", null)] }],
  ["S000033", { bioguide_id: "S000033", full_name: "Sam Sen", terms: [term("senate", "VT", "2025-01-03", null)] }],
]);

const member = { is_stub: false, terms: [term("house", "CA", "2025-01-03", "2027-01-03")] };

describe("similarityBlocks", () => {
  it("keeps the nomination choice's rows, in rank order, with names and labels", () => {
    const rows = [
      row({ other_bioguide_id: "B000002", list: "most", rank: 2, other_party: "R", other_caucus: "R", agreed_votes: 380 }),
      row({ other_bioguide_id: "B000001", list: "most", rank: 1 }),
      row({ other_bioguide_id: "B000001", list: "most", rank: 1, nomination: true, agreed_votes: 1 }),
      row({ other_bioguide_id: "Z000009", list: "least", rank: 1, agreed_votes: 40, shared_votes: 400 }),
    ];
    const [b, ...rest] = similarityBlocks({ rows, missed: [], includeNominations: false, member, others });
    expect(rest).toEqual([]);
    expect(b!.compared).toBe(430);
    expect(b!.most.map((e) => [e.name, e.label, e.agreed])).toEqual([
      ["Bea One", "D-NY", 390],
      ["Bo Two", "R-OH", 380],
    ]);
    // A member the names read doesn't return still shows, by ID, with the party alone.
    expect(b!.least.map((e) => [e.name, e.label, e.rate])).toEqual([["Z000009", "D", 0.1]]);
  });

  it("gives a Congress the member has votes in but no comparisons an empty block, and leaves out Congresses their record doesn't cover", () => {
    const blocks = similarityBlocks({
      rows: [row({ other_bioguide_id: "B000001", list: "most", rank: 1, congress: 118 })],
      missed: [
        { congress: 119, chamber: "house" },
        { congress: 118, chamber: "house" },
      ],
      includeNominations: false,
      member,
      others,
    });
    expect(blocks.map((b) => [b.congress, b.compared, b.most.length])).toEqual([[119, 0, 0]]);
  });

  it("orders Congresses newest first and the House before the Senate", () => {
    const both = { is_stub: false, terms: [term("house", "CA", "2023-01-03", "2025-06-01"), term("senate", "CA", "2025-06-02", null)] };
    const blocks = similarityBlocks({
      rows: [
        row({ other_bioguide_id: "S000033", list: "most", rank: 1, chamber: "senate", other_party: "I", other_caucus: "D", other_independent: true }),
        row({ other_bioguide_id: "B000001", list: "most", rank: 1 }),
        row({ other_bioguide_id: "B000001", list: "most", rank: 1, congress: 118 }),
      ],
      missed: [],
      includeNominations: false,
      member: both,
      others,
    });
    expect(blocks.map((b) => `${b.congress} ${b.chamber}`)).toEqual(["119 house", "119 senate", "118 house"]);
    const sanders = blocks[1]!.most[0]!;
    expect([sanders.label, sanders.independent]).toEqual(["I*-VT", true]);
  });
});

describe("labels", () => {
  it("reads the state from the term in that chamber and Congress", () => {
    expect(stateIn(others.get("B000002"), "house", 118)).toBe("TX");
    expect(stateIn(others.get("B000002"), "house", 119)).toBe("OH");
    expect(stateIn(others.get("B000002"), "senate", 119)).toBeNull();
    expect(stateIn(undefined, "house", 119)).toBeNull();
  });

  it("marks an independent counted with a party", () => {
    expect(similarLabel({ other_party: "I", other_caucus: "D" }, "ME")).toBe("I*-ME");
    expect(similarLabel({ other_party: "I", other_caucus: "I" }, null)).toBe("I");
    expect(similarLabel({ other_party: "R", other_caucus: "R" }, "FL")).toBe("R-FL");
  });

  it("says how many votes went the same way", () => {
    expect(agreementText({ agreed: 1449, shared: 1460 })).toBe("Same way on 1,449 of 1,460 votes");
  });
});

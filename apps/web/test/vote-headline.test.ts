import { describe, expect, it } from "vitest";
import { HEADLINE_MAX, measureName, voteHeadline } from "../lib/format";
import { GLOSSARY, glossaryTerm, termIn } from "../lib/glossary";

const vote = (title: string | null, bill_id: string | null = null) => ({ title, question: "On Passage", bill_id, roll_number: 339 });

describe("measureName", () => {
  it("keeps a short title and drops descriptions and bare numbers", () => {
    expect(measureName("Laken Riley Act")).toBe("Laken Riley Act");
    expect(measureName("GENIUS Act.")).toBe("GENIUS Act");
    expect(measureName("To amend title 38, United States Code, to improve...")).toBeNull();
    expect(measureName("H.R. 2347")).toBeNull();
    expect(measureName("Providing for consideration of the bill (H.R. 2347)")).toBeNull();
    expect(measureName(null)).toBeNull();
  });
});

describe("voteHeadline", () => {
  it("names a House rule by the bills it's for, and keeps the official title", () => {
    const t = "Providing for consideration of the bill (H.R. 2347) to amend the Act; and for other purposes";
    expect(voteHeadline(vote(t))).toEqual({ headline: "Rule for debating H.R. 2347", official: t });
  });

  it("lists up to three bills, then counts the rest", () => {
    const three = "Providing for consideration of the bill (H.R. 11142) to do a; the bill (H.R. 3495) to do b; and the bill (H.R. 5267) to do c";
    expect(voteHeadline(vote(three)).headline).toBe("Rule for debating H.R. 11142, H.R. 3495 and H.R. 5267");
    const four = `${three}; and the bill (H.R. 1) to do d`;
    expect(voteHeadline(vote(four)).headline).toBe("Rule for debating H.R. 11142, H.R. 3495 and 2 more");
  });

  it("says when a rule is for the other chamber's changes", () => {
    const t = "Providing for consideration of the Senate amendment to the bill (H.R. 2347) to amend the Act";
    expect(voteHeadline(vote(t)).headline).toBe("Rule for debating the Senate changes to H.R. 2347");
  });

  it("uses the bill's name when the title is only its number", () => {
    expect(voteHeadline(vote("H.R. 2347, as Amended", "119-hr-2347"), "Laken Riley Act")).toEqual({ headline: "Laken Riley Act", official: null });
    expect(voteHeadline(vote("H R 4776", "119-hr-4776"), "SPEED Act").headline).toBe("SPEED Act");
    // A description isn't a name, so the number stays.
    expect(voteHeadline(vote("H R 4776", "119-hr-4776"), "To amend the Act").headline).toBe("H.R. 4776");
  });

  it("leaves an ordinary title alone and doesn't swap a real title for the bill's name", () => {
    expect(voteHeadline(vote("Motion to Proceed to S.J. Res. 209"), "Some Act")).toEqual({ headline: "Motion to Proceed to S.J. Res. 209", official: null });
  });

  it("cuts a long title at a word and keeps it whole as the official title", () => {
    const t = `Confirmation: ${"Jane Doe of the State of Ohio, to be an Assistant Secretary ".repeat(4)}`.trim();
    const h = voteHeadline(vote(t));
    expect(h.official).toBe(t);
    expect(h.headline.length).toBeLessThanOrEqual(HEADLINE_MAX + 1);
    expect(h.headline.endsWith("…")).toBe(true);
    expect(t.startsWith(h.headline.slice(0, -1))).toBe(true);
  });
});

describe("glossary", () => {
  it("has unique keys and finds terms in vote questions", () => {
    expect(new Set(GLOSSARY.map((t) => t.key)).size).toBe(GLOSSARY.length);
    expect(termIn("On Cloture on the Motion to Proceed")?.key).toBe("cloture");
    expect(termIn("On Motion to Suspend the Rules and Pass")?.key).toBe("suspend-rules");
    expect(termIn("On Ordering the Previous Question")?.key).toBe("previous-question");
    expect(termIn("On Motion to Recommit")?.key).toBe("recommit");
    expect(termIn("On Motion to Table the Motion to Reconsider")?.key).toBe("table");
    expect(termIn("Rule for debating H.R. 2347")?.key).toBe("rule");
    expect(termIn("On Passage")).toBeUndefined();
    expect(termIn(null)).toBeUndefined();
    expect(glossaryTerm("independents")?.term).toContain("I*");
  });
});

describe("review fixes", () => {
  it("takes the motion named first, and only rule and veto wording from a title", async () => {
    const { termIn, termInTitle } = await import("../lib/glossary");
    expect(termIn("On Motion to Table the Motion to Recommit")?.key).toBe("table");
    expect(termInTitle("Seat at the Table Act")).toBeUndefined();
    expect(termInTitle("To waive the application of certain requirements")).toBeUndefined();
    expect(termInTitle("Providing for consideration of the bill (H.R. 1)")?.key).toBe("rule");
  });

  it("says 'the Senate changes' only for a rule on one measure", () => {
    const t = "Providing for consideration of the Senate amendment to the bill (H.R. 1) to do a; and providing for consideration of the bill (H.R. 2) to do b";
    expect(voteHeadline(vote(t)).headline).toBe("Rule for debating H.R. 1 and H.R. 2");
  });

  it("keeps the last word when the cut falls on a space", () => {
    const t = `${"a".repeat(HEADLINE_MAX - 5)} word and more text after it`;
    expect(t[HEADLINE_MAX]).toBe(" ");
    expect(voteHeadline(vote(t)).headline).toBe(`${t.slice(0, HEADLINE_MAX)}…`);
  });
});

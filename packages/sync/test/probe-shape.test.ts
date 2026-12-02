import { describe, expect, it } from "vitest";
import { describeShape, pattern } from "../scripts/probe-shape.js";

describe("the probe's shape summary", () => {
  it("writes ID patterns with letters and digits blanked", () => {
    expect(pattern("HSAG")).toBe("AAAA");
    expect(pattern("hsag03")).toBe("aaaa99");
    expect(pattern("Ranking Member")).toBe("Aaaaaaa Aaaaaa");
    expect(pattern("x".repeat(30))).toBe("text(25-80 chars)");
  });

  it("lists paths, types, array lengths and the few values a field takes", () => {
    const doc = {
      committees: [
        { systemCode: "hsag00", chamber: "House", subcommittees: [{ systemCode: "hsag03" }] },
        { systemCode: "hsju00", chamber: "House", subcommittees: [], parent: null },
      ],
      pagination: { count: 2 },
    };
    expect(describeShape(doc)).toEqual([
      "$: object (1)",
      "$.committees: array (1) length 2",
      "$.committees[]: object (2)",
      '$.committees[].systemCode: string (2) values "hsag00"×1 "hsju00"×1',
      '$.committees[].chamber: string (2) values "House"×2',
      "$.committees[].subcommittees: array (2) length 0-1",
      "$.committees[].subcommittees[]: object (1)",
      '$.committees[].subcommittees[].systemCode: string (1) values "hsag03"×1',
      "$.committees[].parent: null (1)",
      "$.pagination: object (1)",
      "$.pagination.count: number (1)",
    ]);
  });

  it("folds an object keyed by IDs into one map path, and gives patterns for many distinct strings", () => {
    const doc: Record<string, { id: string; side: string }[]> = {};
    for (let i = 0; i < 25; i++) doc[i < 5 ? `SS${String.fromCharCode(65 + i)}A` : `HSA${String.fromCharCode(65 + i)}${String(i).padStart(2, "0")}`] = [{ id: `Q${String(i).padStart(6, "0")}`, side: i % 2 ? "majority" : "minority" }];
    const lines = describeShape(doc);
    expect(lines[0]).toBe("$: object (1) map of 25 keys, key patterns AAAA99×20 AAAA×5");
    expect(lines).toContain("${*}[].id: string (25) 25 distinct, patterns A999999×25");
    expect(lines).toContain('${*}[].side: string (25) values "minority"×13 "majority"×12');
  });
});

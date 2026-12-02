import { describe, expect, it } from "vitest";
import { isSystemCode, legislatorsIdsFor, normalizeCode, systemCodeFor, systemCodeForMembershipKey, unmappedCodes } from "../src/committees/codes.js";

const endsIn00 = (code: string) => code.endsWith("00");

/**
 * Every distinct committee code in bill_committees on Dec 2, 2026 (read from the live database,
 * SELECT only): 69 codes, 52 House (21 full committees, 31 subcommittees) and 17 Senate (14 and 3).
 */
const STORED_DEC_2 = (
  "hlig00 hsag00 hsag03 hsag14 hsag15 hsag16 hsag22 hsag29 hsap00 hsas00 hsba00 hsbu00 hsed00 hsfa00 hsgo00 hsha00 hshm00 " +
  "hshm05 hshm07 hshm08 hshm09 hshm11 hshm12 hsif00 hsif03 hsif14 hsif16 hsif17 hsif18 hsii00 hsii06 hsii10 hsii13 hsii24 " +
  "hsju00 hspw00 hspw02 hspw05 hspw07 hspw12 hspw13 hspw14 hsru00 hssm00 hsso00 hssy00 hsvr00 hsvr03 hsvr08 hsvr09 hsvr10 " +
  "hswm00 slia00 ssaf00 ssaf14 ssbk00 sscm00 sseg00 sseg03 sseg04 ssev00 ssfi00 ssfr00 ssga00 sshr00 ssju00 ssra00 sssb00 ssva00"
).split(" ");

describe("committee codes", () => {
  it("holds the 69 codes stored on Dec 2 as the plan counts them", () => {
    expect(STORED_DEC_2).toHaveLength(69);
    expect(new Set(STORED_DEC_2).size).toBe(69);
    const house = STORED_DEC_2.filter((c) => c.startsWith("h"));
    const senate = STORED_DEC_2.filter((c) => c.startsWith("s"));
    expect([house.length, house.filter(endsIn00).length, senate.length, senate.filter(endsIn00).length]).toEqual([52, 21, 17, 14]);
  });

  it("maps every stored code from congress-legislators' committee and subcommittee IDs and back", () => {
    const misses: string[] = [];
    for (const code of STORED_DEC_2) {
      expect(isSystemCode(code)).toBe(true);
      const ids = legislatorsIdsFor(code)!;
      expect(ids.committeeId).toMatch(/^[A-Z]{4}$/);
      if (systemCodeFor(ids.committeeId, ids.subcommitteeId) !== code) misses.push(code);
    }
    expect(misses).toEqual([]);
    // The two prefixes that aren't hs or ss.
    expect(systemCodeFor("HLIG")).toBe("hlig00");
    expect(systemCodeFor("SLIA")).toBe("slia00");
  });

  it("gives a subcommittee its committee's code plus its own ID", () => {
    expect(systemCodeFor("HSAG")).toBe("hsag00");
    expect(systemCodeFor("HSAG", "03")).toBe("hsag03");
    expect(systemCodeFor(" hsag ", " 29 ")).toBe("hsag29");
    expect(legislatorsIdsFor("hsag03")).toEqual({ committeeId: "HSAG", subcommitteeId: "03" });
    expect(legislatorsIdsFor("ssfi00")).toEqual({ committeeId: "SSFI", subcommitteeId: null });
  });

  it("refuses IDs that don't make a systemCode", () => {
    expect(systemCodeFor("HSA")).toBeNull();
    expect(systemCodeFor("HSAG1")).toBeNull();
    expect(systemCodeFor("HS4G")).toBeNull();
    expect(systemCodeFor("HSAG", "3")).toBeNull();
    expect(systemCodeFor("HSAG", "003")).toBeNull();
    expect(systemCodeFor("HSAG", "00")).toBeNull();
    expect(systemCodeFor("HSAG", "AB")).toBeNull();
    expect(legislatorsIdsFor("hsag3")).toBeNull();
  });

  it("normalizes case and spaces", () => {
    expect(normalizeCode(" HSJU00 ")).toBe("hsju00");
    expect(normalizeCode("hsju")).toBeNull();
    expect(normalizeCode(null)).toBeNull();
    expect(normalizeCode(42)).toBeNull();
  });

  it("maps the two House select bodies whose Congress.gov code starts with hl, both ways", () => {
    expect(systemCodeFor("HSZS")).toBe("hlzs00");
    expect(systemCodeFor("HSQJ")).toBe("hlqj00");
    expect(legislatorsIdsFor("hlzs00")).toEqual({ committeeId: "HSZS", subcommitteeId: null });
    expect(legislatorsIdsFor("hlig09")).toEqual({ committeeId: "HLIG", subcommitteeId: "09" });
  });

  it("reads committee-membership-current.json's keys", () => {
    expect(systemCodeForMembershipKey("HSAG")).toBe("hsag00");
    expect(systemCodeForMembershipKey("HSAG03")).toBe("hsag03");
    expect(systemCodeForMembershipKey("HSQJ")).toBe("hlqj00");
    expect(systemCodeForMembershipKey("JSEC")).toBe("jsec00");
    expect(systemCodeForMembershipKey("HSAG3")).toBeNull();
    expect(systemCodeForMembershipKey("HSAG00")).toBeNull();
    expect(systemCodeForMembershipKey("")).toBeNull();
  });

  it("lists the codes a source doesn't name", () => {
    expect(unmappedCodes(["hsju00", "hsag03", "hsju00", "slia00"], ["hsju00", "slia00"])).toEqual(["hsag03"]);
    expect(unmappedCodes(STORED_DEC_2, STORED_DEC_2)).toEqual([]);
  });
});

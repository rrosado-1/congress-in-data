/**
 * Committee codes. The site keys every committee by Congress.gov's systemCode, as bill_committees
 * stores it: four lower-case letters and two digits, 00 for a full committee (hsju00, ssfi00) and
 * anything else for one of its subcommittees (hsag03). Two live prefixes aren't hs or ss: hlig00
 * (House Intelligence) and slia00 (Senate Indian Affairs).
 *
 * congress-legislators keys committees by thomas_id (HSAG) and subcommittees by the committee's ID
 * plus the subcommittee's own (HSAG + 03). The plan's mapping, lower case plus 00 for a committee
 * and plus the subcommittee's ID for a subcommittee, fits all 69 codes stored on Dec 2, 2026
 * (test/committees-codes.test.ts); whether congress-legislators' IDs really have that form is
 * settled by the probe's fixtures, and codes that don't map are listed in each run's summary.
 */

export type CommitteeChamber = "house" | "senate" | "joint";

const SYSTEM_CODE = /^[a-z]{4}[0-9]{2}$/;

export function isSystemCode(code: string): boolean {
  return SYSTEM_CODE.test(code);
}

/** "HSJU00" or " hsju00 " -> "hsju00"; null when it isn't a systemCode. */
export function normalizeCode(code: string | null | undefined): string | null {
  const value = (code ?? "").trim().toLowerCase();
  return isSystemCode(value) ? value : null;
}

/**
 * congress-legislators' IDs -> Congress.gov's systemCode: ("HSAG") -> "hsag00", ("HSAG", "03") ->
 * "hsag03". Null when the committee ID isn't four letters, or the subcommittee ID isn't two digits
 * (or is 00, which would name the committee itself).
 */
export function systemCodeFor(committeeId: string, subcommitteeId?: string | null): string | null {
  const committee = committeeId.trim().toLowerCase();
  if (!/^[a-z]{4}$/.test(committee)) return null;
  if (subcommitteeId === undefined || subcommitteeId === null) return `${committee}00`;
  const sub = subcommitteeId.trim();
  if (!/^[0-9]{2}$/.test(sub) || sub === "00") return null;
  return `${committee}${sub}`;
}

/** The other way: "hsag03" -> { committeeId: "HSAG", subcommitteeId: "03" }; a full committee has none. */
export function legislatorsIdsFor(code: string): { committeeId: string; subcommitteeId: string | null } | null {
  const value = normalizeCode(code);
  if (!value) return null;
  const sub = value.slice(4);
  return { committeeId: value.slice(0, 4).toUpperCase(), subcommitteeId: sub === "00" ? null : sub };
}

export function isFullCommittee(code: string): boolean {
  return isSystemCode(code) && code.endsWith("00");
}

/** A subcommittee's committee, from the code itself (hsag03 -> hsag00); null for a full committee. */
export function parentCodeOf(code: string): string | null {
  if (!isSystemCode(code) || code.endsWith("00")) return null;
  return `${code.slice(0, 4)}00`;
}

/** The codes of `wanted` that aren't in `known`, sorted: the codes a source couldn't name. */
export function unmappedCodes(wanted: Iterable<string>, known: Iterable<string>): string[] {
  const have = new Set(known);
  return [...new Set(wanted)].filter((c) => !have.has(c)).sort();
}

/**
 * Committee codes. The site keys every committee by Congress.gov's systemCode, as bill_committees
 * stores it: four lower-case letters and two digits (hsju00, ssfi00, hsag03). Most full committees
 * end in 00 and most subcommittees share their committee's first four letters, but not all: on the
 * Dec 2, 2026 lists hlqj00 is a select subcommittee under hsju00, and hzgo34 a task force under
 * hsgo00. So a committee's parent always comes from the sources, never from its code.
 *
 * congress-legislators keys committees by thomas_id (HSAG, HLIG, SLIA, JSEC) and subcommittees by
 * the committee's ID plus the subcommittee's own (HSAG + 03). Lower case plus 00, or plus the
 * subcommittee's ID, gives Congress.gov's code for every committee and subcommittee in its files
 * of Dec 2, 2026 (test/committees-parse.test.ts), except two House select bodies whose
 * Congress.gov code starts with hl: HSZS (hlzs00, the China select committee) and HSQJ (hlqj00,
 * the January 6 select subcommittee). LEGISLATORS_PREFIX_ALIASES holds those two; a code that
 * still doesn't map is counted in each run's summary (onlyInLegislators, unknownCommittees).
 */

export type CommitteeChamber = "house" | "senate" | "joint";

const SYSTEM_CODE = /^[a-z]{4}[0-9]{2}$/;

/** congress-legislators ID (lower case) -> the first four letters of Congress.gov's code. */
export const LEGISLATORS_PREFIX_ALIASES: Readonly<Record<string, string>> = { hszs: "hlzs", hsqj: "hlqj" };

export function isSystemCode(code: string): boolean {
  return SYSTEM_CODE.test(code);
}

/** "HSJU00" or " hsju00 " -> "hsju00"; null when it isn't a systemCode. */
export function normalizeCode(code: unknown): string | null {
  if (typeof code !== "string") return null;
  const value = code.trim().toLowerCase();
  return isSystemCode(value) ? value : null;
}

/**
 * congress-legislators' IDs -> Congress.gov's systemCode: ("HSAG") -> "hsag00", ("HSAG", "03") ->
 * "hsag03", ("HSZS") -> "hlzs00". Null when the committee ID isn't four letters, or the
 * subcommittee ID isn't two digits (or is 00, which would name the committee itself).
 */
export function systemCodeFor(committeeId: string, subcommitteeId?: string | null): string | null {
  const id = committeeId.trim().toLowerCase();
  if (!/^[a-z]{4}$/.test(id)) return null;
  const committee = LEGISLATORS_PREFIX_ALIASES[id] ?? id;
  if (subcommitteeId === undefined || subcommitteeId === null) return `${committee}00`;
  const sub = subcommitteeId.trim();
  if (!/^[0-9]{2}$/.test(sub) || sub === "00") return null;
  return `${committee}${sub}`;
}

/**
 * The key of committee-membership-current.json: a committee's ID ("HSAG") or a committee's ID
 * followed by a subcommittee's ("HSAG03"). Null when it's neither.
 */
export function systemCodeForMembershipKey(key: string): string | null {
  const value = key.trim();
  if (/^[A-Za-z]{4}$/.test(value)) return systemCodeFor(value);
  if (/^[A-Za-z]{4}[0-9]{2}$/.test(value)) return systemCodeFor(value.slice(0, 4), value.slice(4));
  return null;
}

/** The other way: "hsag03" -> { committeeId: "HSAG", subcommitteeId: "03" }, "hlzs00" -> HSZS. */
export function legislatorsIdsFor(code: string): { committeeId: string; subcommitteeId: string | null } | null {
  const value = normalizeCode(code);
  if (!value) return null;
  const prefix = value.slice(0, 4);
  const id = Object.entries(LEGISLATORS_PREFIX_ALIASES).find(([, to]) => to === prefix)?.[0] ?? prefix;
  const sub = value.slice(4);
  return { committeeId: id.toUpperCase(), subcommitteeId: sub === "00" ? null : sub };
}

/** The codes of `wanted` that aren't in `known`, sorted: the codes a source couldn't name. */
export function unmappedCodes(wanted: Iterable<string>, known: Iterable<string>): string[] {
  const have = new Set(known);
  return [...new Set(wanted)].filter((c) => !have.has(c)).sort();
}

/**
 * Shared normalization rules from the build plan's data model.
 */

export type Chamber = "house" | "senate";
export type VotePosition = "yea" | "nay" | "present" | "not_voting";

/**
 * Maps a published roll call position to the stored enum.
 * House Clerk: Aye, Yea, No, Nay, Present, Not Voting.
 * Senate: Yea, Nay, Present, "Present, Giving Live Pair", Not Voting, Guilty, Not Guilty.
 * Returns null for anything unrecognized, so the caller can quarantine the vote.
 */
export function normalizePosition(raw: string): VotePosition | null {
  const value = raw.trim().toLowerCase().replace(/\s+/g, " ");
  switch (value) {
    case "aye":
    case "yea":
    case "yes":
    case "guilty":
      return "yea";
    case "no":
    case "nay":
    case "not guilty":
      return "nay";
    case "present":
    case "present, giving live pair":
      return "present";
    case "not voting":
      return "not_voting";
    default:
      return null;
  }
}

/** Vote IDs: h-119-1-45, s-119-1-123. */
export function voteId(chamber: Chamber, congress: number, session: number, rollNumber: number): string {
  return `${chamber === "house" ? "h" : "s"}-${congress}-${session}-${rollNumber}`;
}

const BILL_TYPES = new Set(["hr", "s", "hjres", "sjres", "hconres", "sconres", "hres", "sres"]);

/** Bill IDs: 119-hr-1234. Accepts Congress.gov's upper-case types (HR, SJRES). */
export function billId(congress: number, billType: string, number: number | string): string {
  const type = billType.toLowerCase().replace(/[^a-z]/g, "");
  if (!BILL_TYPES.has(type)) throw new Error(`Unknown bill type: ${billType}`);
  return `${congress}-${type}-${Number(number)}`;
}

/** First year of a Congress: the 119th began in 2025. */
export function congressStartYear(congress: number): number {
  return 1789 + (congress - 1) * 2;
}

/** Calendar year of a session (session 1 = start year, session 2 = the year after). */
export function sessionYear(congress: number, session: number): number {
  return congressStartYear(congress) + (session - 1);
}

/**
 * The Congress and session in progress on a date. A new Congress starts January 3 of odd years;
 * before that date the previous Congress's last session is still current.
 */
export function currentCongress(date: Date): { congress: number; session: number; year: number } {
  const beforeJan3 = date.getUTCMonth() === 0 && date.getUTCDate() < 3;
  const year = date.getUTCFullYear() - (beforeJan3 ? 1 : 0);
  const congress = Math.floor((year - 1789) / 2) + 1;
  return { congress, session: year - congressStartYear(congress) + 1, year };
}

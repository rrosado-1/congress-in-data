/**
 * House roll calls from the Office of the Clerk (source of record for House votes).
 * One XML file per vote: https://clerk.house.gov/evs/{year}/roll{NNN}.xml
 * <legislator name-id> is the bioguide ID, so no crosswalk is needed.
 *
 * Phase 1: parse vote-metadata and vote-data/recorded-vote, then cross-check nightly
 * against Congress.gov /house-vote (same roll numbers, totals and positions).
 */
export const HOUSE_CLERK_BASE_URL = "https://clerk.house.gov/evs";

export function houseRollCallUrl(year: number, rollNumber: number): string {
  return `${HOUSE_CLERK_BASE_URL}/${year}/roll${String(rollNumber).padStart(3, "0")}.xml`;
}

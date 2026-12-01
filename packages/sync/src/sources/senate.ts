/**
 * Senate roll calls from senate.gov XML (Congress.gov has no Senate vote endpoint).
 * Voters are matched by lis_member_id -> congress-legislators id.lis -> bioguide ID.
 *
 * Phase 1: parse the vote menu and vote files. Quirks to handle (see build plan):
 * cloture votes name the bill in vote_question_text (prefer vote_title), the VP tie-breaker
 * sits outside <members>, impeachment uses Guilty / Not Guilty, and document_type PN is a nomination.
 * The URL shapes below come from the unitedstates/congress scraper and still need one live check.
 */
export const SENATE_LIS_BASE_URL = "https://www.senate.gov/legislative/LIS";

export function senateVoteMenuUrl(congress: number, session: number): string {
  return `${SENATE_LIS_BASE_URL}/roll_call_lists/vote_menu_${congress}_${session}.xml`;
}

export function senateVoteUrl(congress: number, session: number, voteNumber: number): string {
  const number = String(voteNumber).padStart(5, "0");
  return `${SENATE_LIS_BASE_URL}/roll_call_votes/vote${congress}${session}/vote_${congress}_${session}_${number}.xml`;
}

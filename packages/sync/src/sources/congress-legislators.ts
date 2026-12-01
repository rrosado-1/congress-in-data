/**
 * unitedstates/congress-legislators: volunteer-maintained (not official), CC0.
 * Used for the ID crosswalk (bioguide, lis, govtrack, icpsr), party periods,
 * and current committee membership. JSON builds are published on GitHub Pages.
 *
 * Phase 1: load members and party periods; nightly reconcile.
 */
export const CONGRESS_LEGISLATORS_BASE_URL = "https://unitedstates.github.io/congress-legislators";

export const congressLegislatorsFiles = {
  legislatorsCurrent: `${CONGRESS_LEGISLATORS_BASE_URL}/legislators-current.json`,
  legislatorsHistorical: `${CONGRESS_LEGISLATORS_BASE_URL}/legislators-historical.json`,
  committeesCurrent: `${CONGRESS_LEGISLATORS_BASE_URL}/committees-current.json`,
  committeeMembershipCurrent: `${CONGRESS_LEGISLATORS_BASE_URL}/committee-membership-current.json`,
} as const;

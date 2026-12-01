/**
 * unitedstates/congress-legislators: volunteer-maintained (not official), CC0.
 * Used for the ID crosswalk (bioguide, lis, govtrack, icpsr) and party/caucus periods.
 * JSON builds are published on GitHub Pages.
 *
 * Caucus (README, checked Dec 1, 2026): each term's `caucus` is "the party that the legislator
 * caucuses with", set for independents; `party_affiliations` lists dated periods when someone
 * changed party or caucus mid-term. That is the source for which party an independent counts with.
 */
export const CONGRESS_LEGISLATORS_BASE_URL = "https://unitedstates.github.io/congress-legislators";

export const congressLegislatorsFiles = {
  legislatorsCurrent: `${CONGRESS_LEGISLATORS_BASE_URL}/legislators-current.json`,
  legislatorsHistorical: `${CONGRESS_LEGISLATORS_BASE_URL}/legislators-historical.json`,
  committeesCurrent: `${CONGRESS_LEGISLATORS_BASE_URL}/committees-current.json`,
  committeeMembershipCurrent: `${CONGRESS_LEGISLATORS_BASE_URL}/committee-membership-current.json`,
} as const;

/** Keep people who served on or after the start of the 117th Congress (the backfill's floor). */
export const MEMBERS_SINCE = "2021-01-03";

interface LegislatorTerm {
  type: "rep" | "sen";
  start: string;
  end: string;
  state: string;
  district?: number;
  class?: number;
  party?: string;
  caucus?: string;
  party_affiliations?: { start: string; end: string; party: string; caucus?: string }[];
}

export interface Legislator {
  id: { bioguide: string; lis?: string; govtrack?: number; icpsr?: number };
  name: { first: string; last: string; official_full?: string; nickname?: string };
  terms: LegislatorTerm[];
}

export interface MemberRow {
  bioguide_id: string;
  lis_id: string | null;
  govtrack_id: number | null;
  icpsr_id: number | null;
  first_name: string;
  last_name: string;
  full_name: string;
}

export interface TermRow {
  bioguide_id: string;
  chamber: "house" | "senate";
  start_date: string;
  end_date: string | null;
  state: string;
  district: number | null;
  senate_class: number | null;
  party: string;
  caucus: string | null;
}

export interface PartyPeriodRow {
  bioguide_id: string;
  start_date: string;
  end_date: string | null;
  party: string;
  caucus: string | null;
}

export interface MemberData {
  members: MemberRow[];
  terms: TermRow[];
  periods: PartyPeriodRow[];
}

export function buildMemberData(people: Legislator[], since = MEMBERS_SINCE): MemberData {
  const out: MemberData = { members: [], terms: [], periods: [] };
  const seen = new Set<string>();
  for (const person of people) {
    const bioguide = person.id?.bioguide;
    if (!bioguide || seen.has(bioguide)) continue;
    const terms = (person.terms ?? []).filter((t) => t.end >= since);
    if (terms.length === 0) continue;
    seen.add(bioguide);
    const first = person.name.nickname ?? person.name.first;
    out.members.push({
      bioguide_id: bioguide,
      lis_id: person.id.lis ?? null,
      govtrack_id: person.id.govtrack ?? null,
      icpsr_id: person.id.icpsr ?? null,
      first_name: first,
      last_name: person.name.last,
      full_name: person.name.official_full ?? `${person.name.first} ${person.name.last}`,
    });
    const periodStarts = new Set<string>();
    for (const t of terms) {
      out.terms.push({
        bioguide_id: bioguide,
        chamber: t.type === "sen" ? "senate" : "house",
        start_date: t.start,
        end_date: t.end ?? null,
        state: t.state,
        district: t.type === "rep" ? (t.district ?? null) : null,
        senate_class: t.type === "sen" ? (t.class ?? null) : null,
        party: t.party ?? "Unknown",
        caucus: t.caucus ?? null,
      });
      const periods = t.party_affiliations?.length
        ? t.party_affiliations
        : [{ start: t.start, end: t.end, party: t.party ?? "Unknown", caucus: t.caucus }];
      for (const p of periods) {
        if (periodStarts.has(p.start)) continue; // primary key is (bioguide, start)
        periodStarts.add(p.start);
        out.periods.push({ bioguide_id: bioguide, start_date: p.start, end_date: p.end ?? null, party: p.party, caucus: p.caucus ?? null });
      }
    }
  }
  return out;
}

/** Party names as congress-legislators spells them -> the one-letter codes roll calls use. */
export function partyLetter(name: string | null | undefined): string {
  const value = (name ?? "").trim();
  const known: Record<string, string> = { Democrat: "D", Democratic: "D", Republican: "R", Independent: "I", Libertarian: "L" };
  return known[value] ?? (value ? value[0]!.toUpperCase() : "?");
}

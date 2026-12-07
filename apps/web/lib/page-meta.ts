/**
 * Per-page descriptions and structured data (JSON-LD), from the same rows the pages show. Pure, so
 * they're tested; every phrase states what the page holds or what the record says, nothing more.
 */
import { memberPhotoUrl } from "./member-photo";
import { stageText } from "./bill-view";
import type { BillListRow } from "./bills";
import { billLabel, chamberName, dayDate, mediumDate, ordinal, voteTitle } from "./format";
import { memberHeadline } from "./member-stats";
import { SITE_DESCRIPTION, SITE_NAME } from "./site";
import type { MemberSummary, VoteRow } from "./votes";

// ---------------------------------------------------------------------------
// Descriptions.
// ---------------------------------------------------------------------------

/** "H.R. 30: Preventing Violence Against Women by Illegal Aliens Act. Passed the House, Jan 16, 2025. Latest action Jan 17, 2025: …" */
export function billDescription(bill: Pick<BillListRow, "id" | "title" | "status_stage" | "status_detail" | "status_date" | "latest_action_date" | "latest_action_text">): string {
  const parts = [`${billLabel(bill.id)}${bill.title ? `: ${bill.title.trim().replace(/\.$/, "")}` : ""}.`];
  if (bill.status_stage) parts.push(`${stageText(bill.status_stage, bill.status_detail)}${bill.status_date ? `, ${dayDate(bill.status_date)}` : ""}.`);
  if (bill.latest_action_date && bill.latest_action_text) parts.push(`Latest action ${dayDate(bill.latest_action_date)}: ${bill.latest_action_text.trim()}`);
  return parts.join(" ");
}

/** "House roll call 45, Jan 16, 2025: On Passage, H.R. 30. Result: Passed, 263–156." */
export function voteDescription(v: Pick<VoteRow, "chamber" | "roll_number" | "voted_at" | "question" | "title" | "result" | "bill_id" | "official_totals">): string {
  const subject = voteTitle(v).replace(/\.$/, "");
  const what = v.question && v.question !== subject ? `${v.question}, ${subject}` : subject;
  const totals = v.official_totals && !Array.isArray(v.official_totals.candidates) ? `, ${v.official_totals.yea}–${v.official_totals.nay}` : "";
  const result = v.result ? ` Result: ${v.result}${totals}.` : "";
  return `${chamberName(v.chamber)} roll call ${v.roll_number}, ${mediumDate(v.voted_at)}: ${what}.${result}`;
}

/**
 * "Bernard Sanders: Independent, caucusing with the Democrats, Senator for Vermont. Roll call
 * votes, …". The party and seat are the page heading's (memberHeadline).
 */
export function memberDescription(member: Pick<MemberSummary, "full_name" | "terms" | "party_periods">, today: string): string {
  const h = memberHeadline(member, today);
  if (!h) return `${member.full_name}: roll call votes and sponsored bills.`;
  const party = h.party === "Independent" && h.caucus ? `Independent, caucusing with the ${h.caucus}s` : h.party;
  const ended = h.endedOn ? ` (term ended ${dayDate(h.endedOn)})` : "";
  return `${member.full_name}: ${party}, ${h.role} for ${h.place}${ended}. Roll call votes, party statistics, committee seats and sponsored bills.`;
}

export interface CommitteeFacts {
  name: string;
  chamber: "house" | "senate" | "joint";
  subcommittee: boolean;
  congress: number;
  chair: { label: string; name: string } | null;
  ranking: { label: string; name: string } | null;
  /** Members on the roster now; 0 when there's no roster for the Congress. */
  members: number;
  /** Bills referred to the committee itself; null when the counts aren't available. */
  referred: number | null;
}

/**
 * "Judiciary Committee: House committee, 119th Congress. Chair: Jim Jordan; Ranking Member: Jamie
 * Raskin. 45 members. 512 bills referred to it." Each sentence only when the page has the fact.
 */
export function committeeDescription(c: CommitteeFacts): string {
  const kind = `${c.chamber === "joint" ? "Joint" : chamberName(c.chamber)} ${c.subcommittee ? "subcommittee" : "committee"}`;
  const leaders = [c.chair, c.ranking].filter((l): l is { label: string; name: string } => !!l).map((l) => `${l.label}: ${l.name}`);
  return [
    `${c.name}: ${kind}, ${ordinal(c.congress)} Congress.`,
    leaders.length > 0 ? `${leaders.join("; ")}.` : null,
    c.members > 0 ? `${c.members.toLocaleString("en-US")} ${c.members === 1 ? "member" : "members"}.` : null,
    c.referred ? `${c.referred.toLocaleString("en-US")} ${c.referred === 1 ? "bill" : "bills"} referred to it.` : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The list pages' descriptions, from each page's own opening line. */
export function listDescription(page: "votes" | "bills" | "members" | "parties" | "committees", congress: number): string {
  const c = `${ordinal(congress)} Congress`;
  switch (page) {
    case "votes":
      return `Every House and Senate roll call in the ${c}, newest first, each linked to its official record.`;
    case "bills":
      return `Every bill and resolution of the ${c} from Congress.gov, with the stage each has reached. Newest action first.`;
    case "members":
      return `Everyone who served in the ${c}, with how often they voted with their party and how many roll calls they missed.`;
    case "parties":
      return `How often Democrats and Republicans took opposite sides on roll calls in the ${c}, and which members most often voted against their own party.`;
    case "committees":
      return `The House, Senate and joint committees of the ${c} and their subcommittees: who leads each, how its seats split by party, and bills referred.`;
  }
}

export const HOME_DESCRIPTION = SITE_DESCRIPTION;

// ---------------------------------------------------------------------------
// Structured data.
// ---------------------------------------------------------------------------

export type JsonLd = Record<string, unknown>;

/** Serialized for a <script type="application/ld+json">, with `<` escaped so no text can close the tag. */
export function serializeJsonLd(data: JsonLd): string {
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

const absolute = (site: string, path: string) => new URL(path, site).toString();

export function websiteLd(site: string): JsonLd {
  return { "@context": "https://schema.org", "@type": "WebSite", name: SITE_NAME, url: absolute(site, "/"), description: SITE_DESCRIPTION };
}

/** Home > section > … > the page. */
export function breadcrumbLd(site: string, trail: { name: string; path: string }[]): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: trail.map((t, i) => ({ "@type": "ListItem", position: i + 1, name: t.name, item: absolute(site, t.path) })),
  };
}

/**
 * A member as a Person: the name, this page, and the Biographical Directory entry the page already
 * links to. No job title or party: a past member's would be out of date, and the page says both.
 */
export function personLd(site: string, member: Pick<MemberSummary, "bioguide_id" | "full_name" | "depiction_url">): JsonLd {
  const image = memberPhotoUrl(member.depiction_url);
  return {
    "@context": "https://schema.org",
    "@type": "Person",
    name: member.full_name,
    url: absolute(site, `/members/${member.bioguide_id}`),
    identifier: member.bioguide_id,
    sameAs: [`https://bioguide.congress.gov/search/bio/${member.bioguide_id}`],
    ...(image ? { image } : {}),
  };
}

/**
 * House roll calls from the Office of the Clerk (source of record for House votes).
 * One XML file per vote: https://clerk.house.gov/evs/{year}/roll{NNN}.xml
 * <legislator name-id> is the bioguide ID, so no crosswalk is needed.
 *
 * Checked against live files on Dec 1, 2026:
 * - A roll number that doesn't exist yet returns HTTP 200 with a tiny
 *   `<xml>Error sanitizing file ...</xml>` body, not a 404. parseHouseRollCall returns null for it.
 * - The Speaker election records candidate names instead of Yea/Nay, with totals-by-candidate
 *   (including "Present" and "Not Voting" entries) and no totals by party. It's parsed as an
 *   election: each member's choice is kept as written, and the candidate totals go in
 *   candidateTotals.
 * - Members who changed party carry the new letter (e.g. party="I").
 */
import { billId as makeBillId } from "../normalize.js";
import { easternToUtc, monthNumber, parseClock } from "../time.js";
import type { CandidateTotal, ParsedVote, Totals } from "../votes/types.js";
import { asArray, attr, int, parseXml, text } from "../xml.js";

export const HOUSE_CLERK_BASE_URL = "https://clerk.house.gov/evs";

export function houseRollCallUrl(year: number, rollNumber: number): string {
  return `${HOUSE_CLERK_BASE_URL}/${year}/roll${String(rollNumber).padStart(3, "0")}.xml`;
}

type Node = Record<string, unknown>;

function totalsOf(node: Node | undefined): Totals {
  return {
    yea: int(node?.["yea-total"]),
    nay: int(node?.["nay-total"]),
    present: int(node?.["present-total"]),
    not_voting: int(node?.["not-voting-total"]),
  };
}

/** "H R 30" -> 119-hr-30, "H RES 5" -> 119-hres-5, "S 5" -> 119-s-5. Anything else (QUORUM, ADJOURN) -> null. */
export function houseLegisNumToBillId(congress: number, legisNum: string): string | null {
  const m = legisNum.trim().toUpperCase().match(/^(H|S)\s*(R|RES|J\s*RES|CON\s*RES)?\s*(\d+)$/);
  if (!m) return null;
  const chamber = m[1]!.toLowerCase();
  const kind = (m[2] ?? "").replace(/\s+/g, "").toLowerCase();
  const type = chamber === "h" ? (kind === "" ? null : kind === "r" ? "hr" : `h${kind}`) : kind === "" ? "s" : `s${kind}`;
  if (!type || type === "sr") return null;
  try {
    return makeBillId(congress, type, m[3]!);
  } catch {
    return null;
  }
}

/** "Present" and "Not Voting" are listed among an election's candidates; they're not names. */
export const ELECTION_PRESENT = "Present";
export const ELECTION_NOT_VOTING = "Not Voting";

/** An election's totals in yea/nay form: nobody votes yea or nay; present and not voting carry over. */
export function electionTotals(candidates: CandidateTotal[]): Totals {
  const of = (name: string) => candidates.find((c) => c.candidate.toLowerCase() === name.toLowerCase())?.total ?? 0;
  return { yea: 0, nay: 0, present: of(ELECTION_PRESENT), not_voting: of(ELECTION_NOT_VOTING) };
}

function sessionNumber(value: string): number {
  const n = parseInt(value, 10);
  if (!Number.isInteger(n)) throw new Error(`unrecognized session: ${value}`);
  return n;
}

/** "16-Jan-2025" + time-etz "11:00" -> UTC instant. */
function houseVotedAt(date: string, timeNode: unknown): Date {
  const m = date.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (!m) throw new Error(`unrecognized action-date: ${date}`);
  const etz = attr(timeNode, "time-etz") || text(timeNode);
  const [hour, minute] = etz ? parseClock(etz) : [0, 0];
  return easternToUtc(Number(m[3]), monthNumber(m[2]!), Number(m[1]), hour, minute);
}

export function parseHouseRollCall(body: string, sourceUrl: string): ParsedVote | null {
  const doc = parseXml(body);
  const root = doc["rollcall-vote"] as Node | undefined;
  if (!root) return null;
  const meta = root["vote-metadata"] as Node;
  const congress = int(meta["congress"]);
  const session = sessionNumber(text(meta["session"]));
  const rollNumber = int(meta["rollcall-num"]);
  const legisNum = text(meta["legis-num"]);
  const voteType = text(meta["vote-type"]);
  const problems: string[] = [];

  const totalsNode = (meta["vote-totals"] ?? {}) as Node;
  const byCandidate = asArray(totalsNode["totals-by-candidate"] as Node[]);
  const candidateTotals: CandidateTotal[] | null =
    byCandidate.length > 0 ? byCandidate.map((c) => ({ candidate: text(c["candidate"]), total: int(c["candidate-total"]) })) : null;
  if (candidateTotals?.some((c) => !c.candidate)) problems.push("election vote: a candidate total has no name");
  const totals = candidateTotals ? electionTotals(candidateTotals) : totalsOf(totalsNode["totals-by-vote"] as Node | undefined);
  const totalsByParty: Record<string, Totals> = {};
  for (const p of asArray(totalsNode["totals-by-party"] as Node[])) totalsByParty[text(p["party"])] = totalsOf(p);

  const majority = voteType.match(/^(\d\/\d)/)?.[1] ?? null;
  const amendment = text(meta["amendment-num"]);
  const extra: Record<string, string> = { vote_type: voteType };
  if (legisNum) extra.legis_num = legisNum;
  const author = text(meta["amendment-author"]);
  if (author) extra.amendment_author = author;

  const voters = asArray(((root["vote-data"] ?? {}) as Node)["recorded-vote"] as Node[]).map((rv) => {
    const legislator = rv["legislator"];
    return {
      sourceId: attr(legislator, "name-id"),
      name: text(legislator),
      party: attr(legislator, "party"),
      state: attr(legislator, "state"),
      rawPosition: text(rv["vote"]),
    };
  });

  return {
    chamber: "house",
    congress,
    session,
    rollNumber,
    votedAt: houseVotedAt(text(meta["action-date"]), meta["action-time"]),
    question: text(meta["vote-question"]) || null,
    title: text(meta["vote-desc"]) || legisNum || null,
    result: text(meta["vote-result"]) || null,
    majorityRequired: majority,
    billId: houseLegisNumToBillId(congress, legisNum),
    amendmentRef: amendment || null,
    nominationRef: null,
    tieBreaker: null,
    totals,
    totalsByParty: Object.keys(totalsByParty).length > 0 ? totalsByParty : null,
    candidateTotals,
    extra,
    voters,
    sourceUrl,
    sourceModifiedAt: null,
    problems,
  };
}

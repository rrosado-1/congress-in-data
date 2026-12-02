/**
 * Senate roll calls from senate.gov XML (Congress.gov has no Senate vote endpoint).
 * Voters are matched by lis_member_id -> congress-legislators id.lis -> bioguide ID.
 *
 * URL shapes checked against live files on Dec 1, 2026. Quirks handled here:
 * - cloture votes name the bill in vote_question_text, so the title comes from vote_title;
 * - the Vice President's tie-breaking vote sits in <tie_breaker>, outside <members> and outside <count>;
 * - impeachment trials use Guilty / Not Guilty (see normalizePosition);
 * - document_type PN is a nomination; en bloc nomination votes repeat <document> once per nomination;
 * - a vote number that doesn't exist returns an HTML page with HTTP 200, so parseSenateVote returns null.
 */
import { billId as makeBillId } from "../normalize.js";
import { easternToUtc, monthNumber, parseClock } from "../time.js";
import type { ParsedVote } from "../votes/types.js";
import { asArray, int, parseXml, text } from "../xml.js";

export const SENATE_LIS_BASE_URL = "https://www.senate.gov/legislative/LIS";

export function senateVoteMenuUrl(congress: number, session: number): string {
  return `${SENATE_LIS_BASE_URL}/roll_call_lists/vote_menu_${congress}_${session}.xml`;
}

export function senateVoteUrl(congress: number, session: number, voteNumber: number): string {
  const number = String(voteNumber).padStart(5, "0");
  return `${SENATE_LIS_BASE_URL}/roll_call_votes/vote${congress}${session}/vote_${congress}_${session}_${number}.xml`;
}

type Node = Record<string, unknown>;

/** "January 9, 2025,  02:54 PM" (Eastern) -> UTC instant. */
export function parseSenateDate(value: string): Date {
  const m = value.trim().match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4}),?\s+(\d{1,2}:\d{2}\s*[AP]M)$/i);
  if (!m) throw new Error(`unrecognized senate date: ${value}`);
  const [hour, minute] = parseClock(m[4]!);
  return easternToUtc(Number(m[3]), monthNumber(m[1]!), Number(m[2]), hour, minute);
}

/** "S.", "H.R.", "S.J.Res." ... -> bill type; "PN" -> "pn"; others -> the normalized string. */
function documentKind(documentType: string): string {
  return documentType.replace(/[^A-Za-z]/g, "").toLowerCase();
}

export interface SenateMenuEntry {
  voteNumber: number;
  /** "18-Dec" as printed; the year comes from congress_year (the next year for votes after December). */
  date: string;
  /** YYYY-MM-DD */
  isoDate: string;
  yeas: number | null;
  nays: number | null;
}

export function parseSenateVoteMenu(body: string): { congress: number; session: number; year: number; votes: SenateMenuEntry[] } | null {
  const root = parseXml(body)["vote_summary"] as Node | undefined;
  if (!root) return null;
  const year = int(root["congress_year"]);
  const votes = asArray(((root["votes"] ?? {}) as Node)["vote"] as Node[]).map((v) => {
    const date = text(v["vote_date"]);
    const tally = (v["vote_tally"] ?? {}) as Node;
    const num = (n: unknown) => (text(n) === "" ? null : int(n));
    return { voteNumber: int(v["vote_number"]), date, isoDate: "", yeas: num(tally["yeas"]), nays: num(tally["nays"]) };
  });
  // Menu dates have no year. Votes are numbered in date order, so a month earlier than the
  // previous vote's means the session ran into the next year (a vote on January 1 or 2).
  let carry = 0;
  let previousMonth = 0;
  for (const v of [...votes].sort((a, b) => a.voteNumber - b.voteNumber)) {
    const dm = v.date.match(/^(\d{1,2})-([A-Za-z]{3})$/);
    if (!dm) continue;
    const month = monthNumber(dm[2]!);
    if (month < previousMonth) carry += 1;
    previousMonth = month;
    v.isoDate = `${year + carry}-${String(month).padStart(2, "0")}-${dm[1]!.padStart(2, "0")}`;
  }
  return { congress: int(root["congress"]), session: int(root["session"]), year, votes };
}

export function parseSenateVote(body: string, sourceUrl: string): ParsedVote | null {
  const root = parseXml(body)["roll_call_vote"] as Node | undefined;
  if (!root) return null;
  const congress = int(root["congress"]);
  const session = int(root["session"]);
  const documents = asArray(root["document"] as Node[]);
  const nominations: string[] = [];
  let bill: string | null = null;
  for (const d of documents) {
    const kind = documentKind(text(d["document_type"]));
    const name = text(d["document_name"]);
    if (kind === "pn") {
      if (name) nominations.push(name);
    } else if (!bill && kind) {
      try {
        bill = makeBillId(int(d["document_congress"]) || congress, kind, text(d["document_number"]));
      } catch {
        // Not a bill (e.g. a treaty document); the title still names it.
      }
    }
  }
  const amendments = asArray(root["amendment"] as Node[])
    .map((a) => text(a["amendment_number"]))
    .filter(Boolean);

  const count = (root["count"] ?? {}) as Node;
  const tie = (root["tie_breaker"] ?? {}) as Node;
  const tieBy = text(tie["by_whom"]);
  const modified = text(root["modify_date"]);
  const extra: Record<string, string> = {};
  const questionText = text(root["vote_question_text"]);
  if (questionText) extra.vote_question_text = questionText.length > 500 ? `${questionText.slice(0, 497)}...` : questionText;
  const resultText = text(root["vote_result_text"]);
  if (resultText) extra.vote_result_text = resultText;
  if (nominations.length > 1) extra.en_bloc_count = String(nominations.length);

  const voters = asArray(((root["members"] ?? {}) as Node)["member"] as Node[]).map((m) => ({
    sourceId: text(m["lis_member_id"]),
    name: `${text(m["first_name"])} ${text(m["last_name"])}`.trim(),
    party: text(m["party"]),
    state: text(m["state"]),
    rawPosition: text(m["vote_cast"]),
  }));

  return {
    chamber: "senate",
    congress,
    session,
    rollNumber: int(root["vote_number"]),
    votedAt: parseSenateDate(text(root["vote_date"])),
    question: text(root["question"]) || questionText || null,
    title: text(root["vote_title"]) || questionText || null,
    result: text(root["vote_result"]) || null,
    majorityRequired: text(root["majority_requirement"]) || null,
    billId: bill,
    amendmentRef: amendments[0] ?? null,
    nominationRef: nominations.length > 0 ? nominations.join(", ") : null,
    tieBreaker: tieBy ? { by_whom: tieBy, vote: text(tie["tie_breaker_vote"]) } : null,
    totals: { yea: int(count["yeas"]), nay: int(count["nays"]), present: int(count["present"]), not_voting: int(count["absent"]) },
    totalsByParty: null,
    candidateTotals: null,
    extra,
    voters,
    sourceUrl,
    sourceModifiedAt: modified ? parseSenateDate(modified) : null,
    problems: [],
  };
}

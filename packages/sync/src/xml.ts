/**
 * Thin wrapper over fast-xml-parser with the settings both vote sources need:
 * attributes kept (prefix "@_"), values left as strings, and repeated elements always arrays.
 */
import { XMLParser } from "fast-xml-parser";

const ALWAYS_ARRAY = new Set([
  "rollcall-vote.vote-data.recorded-vote",
  "rollcall-vote.vote-metadata.vote-totals.totals-by-party",
  "rollcall-vote.vote-metadata.vote-totals.totals-by-candidate",
  "roll_call_vote.members.member",
  "roll_call_vote.document",
  "roll_call_vote.amendment",
  "vote_summary.votes.vote",
  "vote_summary.votes.vote.en_bloc.matter",
]);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  isArray: (_name, jpath) => ALWAYS_ARRAY.has(String(jpath)),
});

/** Parse XML; a body that isn't XML (an HTML error page, say) parses as an empty document. */
export function parseXml(body: string): Record<string, unknown> {
  try {
    return parser.parse(body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Text content of a parsed node: plain strings, or the #text of an element that also has attributes. */
export function text(node: unknown): string {
  if (node === undefined || node === null) return "";
  if (typeof node === "string" || typeof node === "number") return String(node).trim();
  if (typeof node === "object" && "#text" in (node as Record<string, unknown>)) {
    return String((node as Record<string, unknown>)["#text"]).trim();
  }
  return "";
}

export function attr(node: unknown, name: string): string {
  if (node && typeof node === "object") {
    const value = (node as Record<string, unknown>)[`@_${name}`];
    if (value !== undefined && value !== null) return String(value).trim();
  }
  return "";
}

/** Integer from a node; empty elements (e.g. Senate <present/>) count as 0. */
export function int(node: unknown): number {
  const value = text(node);
  if (value === "") return 0;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`not an integer: ${value}`);
  return n;
}

export function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null || value === "") return [];
  return Array.isArray(value) ? value : [value];
}

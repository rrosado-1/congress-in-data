/**
 * Which name a committee gets in a Congress. Congress.gov's, since it's keyed by the same codes as
 * the bill referrals and covers past Congresses ("Judiciary Committee"); congress-legislators'
 * formal name ("House Committee on the Judiciary") when Congress.gov's list for that Congress lacks
 * the code. congress-legislators' file describes today's committees, so it's used for a Congress
 * only once that Congress's roster has been accepted (see decideRoster): a stale file in early
 * January doesn't name the new Congress's committees.
 */
import type { CommitteeChamber } from "./codes.js";
import type { CongressGovCommittee, LegislatorsCommittee } from "./parse.js";

export interface CommitteeRecord {
  code: string;
  chamber: CommitteeChamber;
  name: string;
  type: string | null;
  parentCode: string | null;
  nameSource: "congress_gov" | "congress_legislators";
  url: string | null;
  jurisdiction: string | null;
}

export interface MergedCommittees {
  /** Sorted by code. */
  records: CommitteeRecord[];
  /** Codes only one source lists (empty when congress-legislators isn't used). */
  onlyInCongressGov: string[];
  onlyInLegislators: string[];
  /** Codes whose parent isn't among the records, so it was left empty. */
  parentsDropped: string[];
}

function byCode<T extends { code: string }>(items: readonly T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) if (!map.has(item.code)) map.set(item.code, item);
  return map;
}

export function mergeCommittees(congressGov: readonly CongressGovCommittee[], legislators: readonly LegislatorsCommittee[] | null): MergedCommittees {
  const cg = byCode(congressGov);
  const leg = byCode(legislators ?? []);
  const codes = [...new Set([...cg.keys(), ...leg.keys()])].sort();
  const known = new Set(codes);
  const records: CommitteeRecord[] = [];
  const parentsDropped: string[] = [];
  for (const code of codes) {
    const a = cg.get(code);
    const b = leg.get(code);
    let parentCode = a?.parentCode ?? b?.parentCode ?? null;
    if (parentCode !== null && (parentCode === code || !known.has(parentCode))) {
      parentsDropped.push(code);
      parentCode = null;
    }
    records.push({
      code,
      chamber: (a?.chamber ?? b?.chamber)!,
      name: (a?.name ?? b?.name)!,
      type: a?.type ?? null,
      parentCode,
      nameSource: a ? "congress_gov" : "congress_legislators",
      url: b?.url ?? null,
      jurisdiction: b?.jurisdiction ?? null,
    });
  }
  return {
    records,
    onlyInCongressGov: legislators === null ? [] : codes.filter((c) => cg.has(c) && !leg.has(c)),
    onlyInLegislators: legislators === null ? [] : codes.filter((c) => leg.has(c) && !cg.has(c)),
    parentsDropped,
  };
}

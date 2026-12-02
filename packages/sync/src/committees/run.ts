/**
 * The nightly committees step (Phase 4, PR 12), run right after members load:
 *
 * - reads congress-legislators' committees-current.json and committee-membership-current.json (no
 *   quota), and Congress.gov's /committee/{congress}/{chamber} for house, senate and joint, 250 a
 *   page (about 3 requests of the nightly job's 100);
 * - parses them (parse.ts), then writes committees, their names for the current Congress, the
 *   membership stints and the snapshot in one transaction (store.ts);
 * - records what it did in sync_runs.summary.committees and adds the cache tags: `committees` when
 *   anything changed, `committee:{code}` for each committee whose record, name or roster changed,
 *   `member:{id}` for each member whose assignments changed (past MAX_COMMITTEE_TAGS, `members`).
 *
 * Like the party statistics, a failure never fails the run: nothing is written, yesterday's data
 * stays, the error is logged and recorded as summary.committees.error, and the next night tries
 * again. Only a clean stop (the run's request budget or time limit) is passed on, as everywhere.
 * Nothing runs in the 30-minute sync: rosters change rarely.
 */
import { createHash } from "node:crypto";
import { RunStoppedError } from "../budget.js";
import { createBillApi, CongressGovHttpError, type BillApi } from "../bills/api.js";
import { MAX_PAGE_SIZE } from "../congress-gov/client.js";
import { fetchWithRetry, userAgent } from "../http.js";
import type { JobContext } from "../jobs/context.js";
import { log } from "../log.js";
import { currentCongress } from "../normalize.js";
import { congressLegislatorsFiles } from "../sources/congress-legislators.js";
import type { CommitteeChamber } from "./codes.js";
import { committeeParsers, type CommitteeParsers, type CongressGovCommittee, type LegislatorsCommittee, type RosterEntry } from "./parse.js";
import { storeCommittees, type CommitteeWriteResult } from "./store.js";
import { utcDay } from "./stints.js";

/** The site's cache tag for pages that read committees (PR 13 adds it to the bill pages' names read). */
export const COMMITTEES_TAG = "committees";
/** committee:{code} and member:{id} tags per run; past this, member tags give way to `members`. */
export const MAX_COMMITTEE_TAGS = 1_000;
export const COMMITTEE_LIST_CHAMBERS: readonly CommitteeChamber[] = ["house", "senate", "joint"];
/** Pages of one chamber's list; at 250 a page a chamber needs one or two. */
export const MAX_LIST_PAGES = 4;

export interface CommitteeSources {
  congressGov: CongressGovCommittee[];
  legislators: LegislatorsCommittee[];
  roster: RosterEntry[];
  membershipHash: string;
  /** Entries the parsers couldn't read, per file. */
  skipped: { congressGov: number; legislators: number; membership: number };
  /** Chambers whose list Congress.gov doesn't have for this Congress yet (404 on the first page). */
  notListed: CommitteeChamber[];
}

async function fetchText(ctx: JobContext, url: string): Promise<string> {
  const response = await fetchWithRetry(url, { headers: { "user-agent": userAgent(ctx.env.contactUrl) } }, { fetchImpl: ctx.fetchImpl, sleep: ctx.sleep });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.text();
}

/** Every page of one chamber's committee list; null when Congress.gov doesn't list the chamber for this Congress. */
async function readList(api: BillApi, parsers: CommitteeParsers, congress: number, chamber: CommitteeChamber): Promise<{ items: CongressGovCommittee[]; skipped: number } | null> {
  const items: CongressGovCommittee[] = [];
  let skipped = 0;
  let offset = 0;
  for (let page = 0; ; page++) {
    if (page >= MAX_LIST_PAGES) throw new Error(`/committee/${congress}/${chamber} has more than ${MAX_LIST_PAGES} pages`);
    let body;
    try {
      body = await api.get(`/committee/${congress}/${chamber}`, { limit: MAX_PAGE_SIZE, offset });
    } catch (error) {
      // A new Congress's list may not exist yet. Past the first page a 404 is an error.
      if (error instanceof CongressGovHttpError && error.status === 404 && offset === 0) return null;
      throw error;
    }
    const parsed = parsers.congressGovList(body);
    items.push(...parsed.items);
    skipped += parsed.skipped.length;
    const read = parsed.items.length + parsed.skipped.length;
    offset += read;
    if (read === 0) break;
    if (parsed.count === null) {
      if (read >= MAX_PAGE_SIZE) throw new Error(`/committee/${congress}/${chamber}: a full page with no pagination.count`);
      break;
    }
    if (offset >= parsed.count) break;
  }
  return { items, skipped };
}

export async function readCommitteeSources(ctx: JobContext, api: BillApi, congress: number, parsers: CommitteeParsers = committeeParsers): Promise<CommitteeSources> {
  const [committeesText, membershipText] = await Promise.all([
    fetchText(ctx, congressLegislatorsFiles.committeesCurrent),
    fetchText(ctx, congressLegislatorsFiles.committeeMembershipCurrent),
  ]);
  const legislators = parsers.legislatorsCommittees(JSON.parse(committeesText) as unknown);
  const membership = parsers.membership(JSON.parse(membershipText) as unknown);
  const congressGov: CongressGovCommittee[] = [];
  const notListed: CommitteeChamber[] = [];
  let congressGovSkipped = 0;
  for (const chamber of COMMITTEE_LIST_CHAMBERS) {
    const list = await readList(api, parsers, congress, chamber);
    if (list === null) {
      notListed.push(chamber);
      continue;
    }
    congressGov.push(...list.items);
    congressGovSkipped += list.skipped;
  }
  return {
    congressGov,
    legislators: legislators.items,
    roster: membership.items,
    membershipHash: createHash("sha256").update(membershipText).digest("hex"),
    skipped: { congressGov: congressGovSkipped, legislators: legislators.skipped.length, membership: membership.skipped.length },
    notListed,
  };
}

/** The cache tags for a night's write. */
export function committeeTags(result: Pick<CommitteeWriteResult, "changedCommittees" | "rosterChangedCommittees" | "rosterChangedMembers">): string[] {
  const codes = [...new Set([...result.changedCommittees, ...result.rosterChangedCommittees])].sort();
  if (codes.length === 0 && result.rosterChangedMembers.length === 0) return [];
  const tags = [COMMITTEES_TAG, ...codes.slice(0, MAX_COMMITTEE_TAGS).map((c) => `committee:${c}`)];
  if (tags.length + result.rosterChangedMembers.length <= MAX_COMMITTEE_TAGS + 1) tags.push(...result.rosterChangedMembers.map((id) => `member:${id}`));
  else tags.push("members");
  return tags;
}

export interface CommitteesRunOptions {
  api?: BillApi;
  parsers?: CommitteeParsers;
  now?: () => number;
}

/**
 * Reads, writes and tags. Records the outcome in ctx.summary.committees and adds the tags to
 * ctx.changedTags. Never throws, except a RunStoppedError (the run's budget or time ran out).
 */
export async function runCommittees(ctx: JobContext, options: CommitteesRunOptions = {}): Promise<CommitteeWriteResult | null> {
  const clock = options.now ?? Date.now;
  const started = clock();
  const requestsBefore = ctx.budget.requestsUsed;
  const date = ctx.now();
  const congress = currentCongress(date).congress;
  try {
    const sources = await readCommitteeSources(ctx, options.api ?? createBillApi(ctx), congress, options.parsers);
    const result = await storeCommittees(ctx.sql, {
      congress,
      today: utcDay(date),
      congressGov: sources.congressGov,
      legislators: sources.legislators,
      roster: sources.roster,
      membershipHash: sources.membershipHash,
    });
    const tags = committeeTags(result);
    for (const tag of tags) ctx.changedTags.add(tag);
    const { rosterChangedCommittees, rosterChangedMembers, changedCommittees, ...rest } = result;
    ctx.summary.committees = {
      ...rest,
      changedCommittees: changedCommittees.length,
      changedCommitteeCodes: changedCommittees.slice(0, 20),
      rosterChangedCommittees: rosterChangedCommittees.length,
      rosterChangedMembers: rosterChangedMembers.length,
      skipped: sources.skipped,
      notListed: sources.notListed,
      tags: tags.length,
      requests: ctx.budget.requestsUsed - requestsBefore,
      ms: clock() - started,
    };
    log(result.roster.written ? "info" : "warn", "committees loaded", { ...(ctx.summary.committees as Record<string, unknown>) });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.summary.committees = { congress, error: message, requests: ctx.budget.requestsUsed - requestsBefore, ms: clock() - started };
    if (error instanceof RunStoppedError) throw error;
    log("error", "committees step failed; the site keeps the previous committees", { error: message });
    return null;
  }
}

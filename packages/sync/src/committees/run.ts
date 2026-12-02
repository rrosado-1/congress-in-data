/**
 * The nightly committees step (Phase 4, PR 12), run right after members load:
 *
 * - reads congress-legislators' committees-current.json and committee-membership-current.json (no
 *   quota), and Congress.gov's /committee/{congress}/{chamber} for house, senate and joint, 250 a
 *   page (about 6 requests of the nightly job's 100: two a chamber; see readList);
 * - parses them (parse.ts), then writes committees, their names for the current Congress, the
 *   membership stints and the snapshot in one transaction (store.ts);
 * - records what it did in sync_runs.summary.committees and adds the cache tags: `committees` when
 *   anything changed, `committee:{code}` for each committee whose record, name or roster changed,
 *   `member:{id}` for each member whose assignments changed (past MAX_COMMITTEE_TAGS, `members`).
 *
 * Like the party statistics, a failure never fails the run: nothing is written, yesterday's data
 * stays, the error is logged and recorded as summary.committees.error, and the next night tries
 * again. Only a clean stop (the run's request budget or time limit) is passed on, as everywhere.
 *
 * Congress.gov's lists are the exception: when one fails (any error but a clean stop), the roster
 * is still written, from congress-legislators' files, with the committee
 * names already stored for the Congress (congress-legislators' names for codes not stored yet).
 * The error goes in summary.committees.congressGovError, which the health check reports, and
 * Congress.gov's names wait for the next night.
 *
 * A 404 on a list's first page is the one answer that depends on what's stored. For a chamber whose
 * names for the Congress aren't stored yet, it means Congress.gov doesn't list the new Congress's
 * committees yet (January): not a failure, the chamber goes in summary.committees.notListed. For a
 * chamber Congress.gov has listed before, it's a failure like any other: taken as "no committees",
 * it would mark every committee of that chamber as no longer current and replace its names with
 * congress-legislators', on the word of one bad answer.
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
import { storeCommittees, storedListChambers, type CommitteeWriteResult, type RosterOutcome } from "./store.js";
import { utcDay } from "./stints.js";

/** The site's cache tag for pages that read committees (PR 13 adds it to the bill pages' names read). */
export const COMMITTEES_TAG = "committees";
/** committee:{code} and member:{id} tags per run; past this, member tags give way to `members`. */
export const MAX_COMMITTEE_TAGS = 1_000;
export const COMMITTEE_LIST_CHAMBERS: readonly CommitteeChamber[] = ["house", "senate", "joint"];
/** Pages of one chamber's list; at 250 a page a chamber needs two or three (see readList). */
export const MAX_LIST_PAGES = 4;
/** Skipped or noted entries listed by place in the run summary (the rest are counted). */
const MAX_EXAMPLES = 10;

export interface CommitteeSources {
  /** null when a list failed: the store then uses the names it holds (see storeCommittees). */
  congressGov: CongressGovCommittee[] | null;
  /** Why, when congressGov is null. */
  congressGovError: string | null;
  legislators: LegislatorsCommittee[];
  roster: RosterEntry[];
  membershipHash: string;
  /** Entries the parsers couldn't read, per file. */
  skipped: { congressGov: number; legislators: number; membership: number };
  /** Roster entries kept with an unknown title or side left out. */
  noted: { membership: number };
  /** Where the first skipped and noted entries are, with why; never their content. */
  examples: { file: string; reason: string; at: string }[];
  /**
   * Chambers whose list answered 404 on its first page. Congress.gov doesn't have it for this
   * Congress yet, unless its names are stored already: then the 404 is a failure (congressGovError).
   */
  notListed: CommitteeChamber[];
  /** What each chamber's list held. */
  lists: Partial<Record<CommitteeChamber, Omit<ListRead, "items">>>;
  /** Chambers whose pagination.count differs from the distinct codes listed. */
  countMismatches: { chamber: CommitteeChamber; count: number; listed: number }[];
}

async function fetchText(ctx: JobContext, url: string): Promise<string> {
  const response = await fetchWithRetry(url, { headers: { "user-agent": userAgent(ctx.env.contactUrl) } }, { fetchImpl: ctx.fetchImpl, sleep: ctx.sleep });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.text();
}

/** What one chamber's list held, for the run summary. */
export interface ListRead {
  items: CongressGovCommittee[];
  /** Distinct codes listed as entries of their own. */
  listed: number;
  /** Subcommittees only nested under their committee. */
  nestedOnly: number;
  /** pagination.count on the last page read; null when absent. */
  count: number | null;
  pages: number;
  /** Listed entries whose code an earlier entry already had. */
  duplicates: number;
  skipped: number;
}

/**
 * Every page of one chamber's committee list; null when Congress.gov doesn't list the chamber for
 * this Congress (404 on the first page). Congress.gov's pages can come back short of `limit` with
 * more to come, and pagination.count can disagree with what it lists (Dec 2, 2026: the House's
 * first page held 136 of a count of 137, and offset 136 returned hsru00 again; the Senate's held
 * 91 of 92, and offset 91 returned none). So it pages by offset until a page is empty or adds no
 * code it hadn't listed, trusting neither count nor next; a count that differs from what was listed
 * goes in the run summary, not an error.
 */
async function readList(api: BillApi, parsers: CommitteeParsers, congress: number, chamber: CommitteeChamber): Promise<ListRead | null> {
  const byCode = new Map<string, CongressGovCommittee>();
  let skipped = 0;
  let duplicates = 0;
  let count: number | null = null;
  let offset = 0;
  let pages = 0;
  for (;;) {
    if (pages >= MAX_LIST_PAGES) throw new Error(`/committee/${congress}/${chamber} still had new entries after ${MAX_LIST_PAGES} pages`);
    let body;
    try {
      body = await api.get(`/committee/${congress}/${chamber}`, { limit: MAX_PAGE_SIZE, offset });
    } catch (error) {
      // A new Congress's list may not exist yet. Past the first page a 404 is an error.
      if (error instanceof CongressGovHttpError && error.status === 404 && offset === 0) return null;
      throw error;
    }
    pages++;
    const parsed = parsers.congressGovList(body);
    count = parsed.count ?? count;
    skipped += parsed.skipped.length;
    let fresh = 0;
    for (const item of parsed.items) {
      const had = byCode.get(item.code);
      if (had === undefined || (!had.listed && item.listed)) {
        byCode.set(item.code, item);
        if (item.listed) fresh++;
      } else if (item.listed) duplicates++;
    }
    offset += parsed.entries;
    if (parsed.entries === 0 || fresh === 0) break;
  }
  const items = [...byCode.values()];
  const listed = items.filter((i) => i.listed).length;
  return { items, listed, nestedOnly: items.length - listed, count, pages, duplicates, skipped };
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
  const lists: CommitteeSources["lists"] = {};
  const countMismatches: CommitteeSources["countMismatches"] = [];
  const listSkipped: { reason: string; at: string }[] = [];
  let congressGovSkipped = 0;
  let congressGovError: string | null = null;
  try {
    for (const chamber of COMMITTEE_LIST_CHAMBERS) {
      const list = await readList(api, parsers, congress, chamber);
      if (list === null) {
        notListed.push(chamber);
        continue;
      }
      const { items, ...stats } = list;
      congressGov.push(...items);
      congressGovSkipped += list.skipped;
      lists[chamber] = stats;
      if (list.count !== null && list.count !== list.listed) countMismatches.push({ chamber, count: list.count, listed: list.listed });
      if (list.skipped > 0) listSkipped.push({ reason: `${list.skipped} unreadable`, at: chamber });
    }
  } catch (error) {
    // The run's budget or time ran out: stop, as everywhere. Any other failure leaves the names to
    // the next night, and the roster from congress-legislators is still written.
    if (error instanceof RunStoppedError) throw error;
    congressGovError = error instanceof Error ? error.message : String(error);
  }
  if (congressGovError === null && notListed.length > 0) {
    // A list Congress.gov gave before and now answers 404 for has failed; it hasn't emptied.
    const stored = await storedListChambers(ctx.sql, congress);
    const gone = notListed.filter((chamber) => stored.has(chamber));
    if (gone.length > 0) {
      congressGovError = `Congress.gov answered 404 for the ${gone.join(" and ")} committee list of Congress ${congress}, whose names are stored`;
    }
  }
  const examples = [
    ...listSkipped.map((s) => ({ file: "congress_gov", ...s })),
    ...legislators.skipped.map((s) => ({ file: "committees_current", ...s })),
    ...membership.skipped.map((s) => ({ file: "membership", ...s })),
    ...membership.notes.map((s) => ({ file: "membership", ...s })),
  ].slice(0, MAX_EXAMPLES);
  return {
    congressGov: congressGovError === null ? congressGov : null,
    congressGovError,
    legislators: legislators.items,
    roster: membership.items,
    membershipHash: createHash("sha256").update(membershipText).digest("hex"),
    skipped: { congressGov: congressGovSkipped, legislators: legislators.skipped.length, membership: membership.skipped.length },
    noted: { membership: membership.notes.length },
    examples,
    notListed,
    lists,
    countMismatches,
  };
}

/**
 * The cache tags for a night's write. A written roster snapshot always sends `committees`, even on a
 * night when nothing changed: it moves the snapshot day and every running stint's last_seen
 * forward, and the committee pages read both, so they're refreshed together rather than each
 * expiring on its own (one revalidation a night).
 */
export function committeeTags(
  result: Pick<CommitteeWriteResult, "changedCommittees" | "rosterChangedCommittees" | "rosterChangedMembers"> & { roster?: Pick<RosterOutcome, "written"> },
): string[] {
  const codes = [...new Set([...result.changedCommittees, ...result.rosterChangedCommittees])].sort();
  if (codes.length === 0 && result.rosterChangedMembers.length === 0) return result.roster?.written ? [COMMITTEES_TAG] : [];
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
    if (sources.congressGovError !== null) {
      log("warn", "Congress.gov's committee list failed; the roster was written with the stored names", { error: sources.congressGovError });
    }
    const tags = committeeTags(result);
    for (const tag of tags) ctx.changedTags.add(tag);
    const { rosterChangedCommittees, rosterChangedMembers, changedCommittees, ...rest } = result;
    ctx.summary.committees = {
      ...rest,
      ...(sources.congressGovError !== null ? { congressGovError: sources.congressGovError } : {}),
      changedCommittees: changedCommittees.length,
      changedCommitteeCodes: changedCommittees.slice(0, 20),
      rosterChangedCommittees: rosterChangedCommittees.length,
      rosterChangedMembers: rosterChangedMembers.length,
      skipped: sources.skipped,
      noted: sources.noted,
      examples: sources.examples,
      notListed: sources.notListed,
      lists: sources.lists,
      countMismatches: sources.countMismatches,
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

/**
 * Nightly reconcile.
 *
 * Phase 1:
 *  - Members and party/caucus periods from congress-legislators.
 *  - Re-fetch the last 7 days of votes (both sessions during the week after a session boundary),
 *    and retry quarantined votes against the fresh member data, each at most
 *    MAX_QUARANTINE_RETRIES times (see jobs/votes.ts).
 *  - Cross-check House votes against Congress.gov /house-vote (totals by party, member positions);
 *    any mismatch quarantines the vote.
 * Phase 2: records the database size in the run summary, so growth toward the free 500 MB is visible,
 * and re-links every vote to the bills whose actions cite it, listing disagreements between a
 * vote file's bill and the actions', roll calls cited by actions but not stored, and votes naming
 * a bill that isn't stored (sync_runs.summary.vote_bill_links). Then recomputes the derived status
 * of bills whose actions cite a roll call, from the stored actions and roll calls (summary.bill_status;
 * a roll call stored after its bill can change a result), and checks that every law Congress.gov lists for the
 * current Congress is stored at Became law (summary.law_check: one request per 250 laws, the
 * only Congress.gov requests in Phase 2's part).
 * Phase 4: right after members load, committees and their members (committees/run.ts): names from
 * Congress.gov's /committee lists (about 3 requests) and congress-legislators, membership stints from
 * congress-legislators' roster file (summary.committees). A failure there is recorded and the run
 * carries on, like the party statistics; only a clean stop (budget, time) ends the run.
 * Phase 5: after the bill status recompute, bills with stored actions but no stage get one, oldest id first,
 * at most SELF_HEAL_STAGE_LIMIT (default 5,000) a night, with no Congress.gov requests
 * (bills/status-run.ts, healUnstagedForRun; summary.stage_heal).
 * Member photos (Dec 7, 2026): right after committees, every member's Congress.gov photo link and
 * credit from /member/congress/{congress} (member-photos.ts; about 3 requests, summary.member_photos).
 * A failure there is recorded and the run carries on, like committees.
 * Later phases: /member?fromDateTime.
 */
import { databaseSizeBytes, formatMb } from "../guard.js";
import { RunStoppedError } from "../budget.js";
import { createBillApi } from "../bills/api.js";
import { linkVotesToBills } from "../bills/link.js";
import { checkLaws, healUnstagedForRun, recomputeForRun } from "../bills/status-run.js";
import { currentCongress } from "../normalize.js";
import { failStaleRuns } from "../sync-runs.js";
import { log } from "../log.js";
import { indexFromData, loadMembers } from "../members.js";
import { runCommittees } from "../committees/run.js";
import { runMemberPhotos } from "../member-photos.js";
import type { JobContext } from "./context.js";
import { reconcileVotes } from "./votes.js";

export async function runNightly(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const abandoned = await failStaleRuns(ctx.sql);
  if (abandoned.length > 0) log("warn", "marked abandoned runs as failed", { ids: abandoned });
  // Measured first, so it's in the summary even if the run stops on its request budget later.
  const size = await databaseSizeBytes(ctx.sql);
  ctx.summary.database_size_bytes = size;
  log("info", "database size", { bytes: size, size: formatMb(size), limit: formatMb(ctx.guard.sizeLimitBytes) });
  const index = indexFromData(await loadMembers(ctx));
  // Rosters are checked against the members and terms just loaded. Never throws but a clean stop.
  await runCommittees(ctx);
  // Photos for the members just loaded. Never throws but a clean stop.
  await runMemberPhotos(ctx);
  try {
    await reconcileVotes(ctx, index);
  } catch (error) {
    // Link anyway: the links only read what's stored. The vote step's error is the run's error.
    await linkVotesToBills(ctx).catch((linkError: unknown) =>
      log("error", "linking votes to bills failed", { error: linkError instanceof Error ? linkError.message : String(linkError) }),
    );
    throw error;
  }
  await linkVotesToBills(ctx);
  await recomputeForRun(ctx);
  try {
    // After the recompute (which already redid the bills citing votes) and before the law check
    // (an unstaged law would show there as stored at another stage).
    await healUnstagedForRun(ctx);
  } catch (error) {
    // Recorded like the other sections; the night's other work goes on.
    if (error instanceof RunStoppedError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    ctx.summary.stage_heal = { error: message };
    log("warn", "self-heal of bill stages failed", { error: message });
  }
  try {
    await checkLaws(ctx, createBillApi(ctx), currentCongress(ctx.now()).congress);
  } catch (error) {
    // The check reports; a failed read of the list shouldn't fail the night's other work.
    if (error instanceof RunStoppedError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    ctx.summary.law_check = { error: message };
    log("warn", "law check failed", { error: message });
  }
  return {};
}

/**
 * Roll calls and bills, linked both ways (plan: Linking votes to bills).
 *
 * votes.bill_id comes from the vote file. Each bill action's recordedVotes name roll calls
 * (stored as bill_actions.vote_ids), and reconcile_vote_bills() (see the migration) writes the
 * citing bill into votes.bill_id_from_actions. votes.bill_link then says how the two compare:
 * agree, file_only, actions_only or disagree; the site uses votes.linked_bill_id (the file's bill,
 * else the actions'). A rule vote stays linked to its H.Res.; the bill page finds it through the
 * bill's own actions.
 *
 * Run after every bill sync and nightly over everything. It's a few thousand rows, one statement.
 */
import { log } from "../log.js";
import type { JobContext } from "../jobs/context.js";
import { addBillTags } from "./ingest.js";

export interface LinkSummary {
  changed: number;
  /** Votes whose file and actions name different bills (the file's wins), with up to 20 IDs. */
  disagree: number;
  disagreeIds: string[];
  /** Roll calls cited by bill actions that aren't stored (a vote file that failed), up to 20. */
  missingVotes: number;
  missingVoteIds: string[];
  /** Votes naming a bill that isn't stored yet (treaty documents are expected here). */
  unstoredBills: number;
}

export async function linkVotesToBills(ctx: JobContext): Promise<LinkSummary> {
  const changed = await ctx.sql<{ vote_id: string; bill_id: string | null; previous_bill_id: string | null }[]>`
    select vote_id, bill_id, previous_bill_id from reconcile_vote_bills()`;
  for (const row of changed) {
    ctx.changedTags.add("votes");
    ctx.changedTags.add(`vote:${row.vote_id}`);
    addBillTags(ctx, row.bill_id, row.previous_bill_id);
  }

  const [counts] = await ctx.sql<{ disagree: number; disagree_ids: string[] | null; unstored_bills: number }[]>`
    select
      count(*) filter (where v.bill_link = 'disagree')::int as disagree,
      (array_agg(v.id order by v.id) filter (where v.bill_link = 'disagree'))[1:20] as disagree_ids,
      count(*) filter (where v.bill_id is not null and not exists (select 1 from bills b where b.id = v.bill_id))::int as unstored_bills
    from votes v`;
  const missing = await ctx.sql<{ vote_id: string }[]>`
    select distinct c.vote_id
    from bill_actions a cross join lateral unnest(a.vote_ids) as c(vote_id)
    where a.vote_ids is not null and not exists (select 1 from votes v where v.id = c.vote_id)
    order by c.vote_id`;

  const summary: LinkSummary = {
    changed: changed.length,
    disagree: counts?.disagree ?? 0,
    disagreeIds: counts?.disagree_ids ?? [],
    missingVotes: missing.length,
    missingVoteIds: missing.slice(0, 20).map((m) => m.vote_id),
    unstoredBills: counts?.unstored_bills ?? 0,
  };
  ctx.summary.vote_bill_links = summary;
  if (summary.changed > 0 || summary.disagree > 0 || summary.missingVotes > 0) log("info", "votes linked to bills", { ...summary });
  return summary;
}

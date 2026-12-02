/**
 * Writes one roll call: the vote row, its member positions (election_votes for an election) and
 * the source payload, in one transaction so the site never sees half a vote. An unchanged source
 * file (same sha256) is skipped; the hash is also kept in official_totals.source_hash, since old
 * payloads are pruned.
 *
 * A file whose roll call ID is already stored from a different file is refused ("conflict")
 * rather than overwriting it. Vote IDs assume roll numbers restart with each session; if a source
 * ever numbered otherwise (a vote of the outgoing Congress filed in the new year's directory,
 * say), two files could claim one ID, and the run reports it instead of losing a vote.
 */
import { createHash } from "node:crypto";
import type postgres from "postgres";
import type { Sql } from "../db.js";
import type { BuiltVote } from "./build.js";

export type VoteSource = "house-clerk" | "senate";

/** Result of Congress.gov's cross-check of a House vote, kept in votes.official_totals.congress_gov. */
export interface CrossCheck {
  status: "match" | "mismatch" | "not_listed";
  checked_at: string;
  update_date?: string;
  detail?: string;
}

export function sha256(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

export interface StoreOptions {
  /** Rebuild even if the source file is unchanged (e.g. after a member data fix). */
  force?: boolean;
}

export type StoreOutcome = "unchanged" | "published" | "quarantined" | "conflict";

export async function storeVote(sql: Sql, source: VoteSource, built: BuiltVote, body: string, options: StoreOptions = {}): Promise<StoreOutcome> {
  const p = built.parsed;
  const hash = sha256(body);
  return sql.begin(async (tx) => {
    const [previous] = await tx<{ hash: string | null; check: CrossCheck | null; status: string; source_url: string }[]>`
      select coalesce(r.hash, v.official_totals ->> 'source_hash') as hash, v.official_totals -> 'congress_gov' as check, v.status,
             v.source_url
      from votes v left join raw_payloads r on r.source = ${source} and r.key = v.source_url
      where v.id = ${built.id}
      for update of v`;
    if (previous && previous.source_url !== p.sourceUrl) return "conflict";
    if (previous && previous.hash === hash && !options.force) return "unchanged";

    // A Congress.gov check only still applies if the Clerk file hasn't changed since.
    const check = previous && previous.hash === hash ? previous.check : null;
    const problems = [...built.problems];
    if (check?.status === "mismatch") problems.push(`Congress.gov disagrees: ${check.detail ?? "see sync log"}`);
    const status = problems.length === 0 ? "published" : "quarantined";

    const officialTotals = {
      ...p.totals,
      ...(p.totalsByParty ? { by_party: p.totalsByParty } : {}),
      ...(p.candidateTotals ? { candidates: p.candidateTotals } : {}),
      counted: built.counted,
      source: p.extra,
      // Kept here too so the unchanged-file check survives pruning of old raw_payloads.
      source_hash: hash,
      ...(built.warnings.length ? { warnings: built.warnings.slice(0, 20) } : {}),
      ...(check ? { congress_gov: check } : {}),
    };

    await tx`
      insert into votes (
        id, chamber, congress, session, roll_number, voted_at, question, title, result, majority_required,
        bill_id, amendment_ref, nomination_ref, tie_breaker, official_totals, status, quarantine_reason,
        source_url, source_modified_at, kind, updated_at
      ) values (
        ${built.id}, ${p.chamber}, ${p.congress}, ${p.session}, ${p.rollNumber}, ${p.votedAt}, ${p.question}, ${p.title},
        ${p.result}, ${p.majorityRequired}, ${p.billId}, ${p.amendmentRef}, ${p.nominationRef},
        ${p.tieBreaker ? tx.json(p.tieBreaker) : null}, ${tx.json(officialTotals as unknown as postgres.JSONValue)},
        ${status}, ${problems.length ? problems.join("; ") : null}, ${p.sourceUrl}, ${p.sourceModifiedAt}, ${built.kind}, now()
      )
      on conflict (id) do update set
        voted_at = excluded.voted_at, question = excluded.question, title = excluded.title, result = excluded.result,
        majority_required = excluded.majority_required, bill_id = excluded.bill_id, amendment_ref = excluded.amendment_ref,
        nomination_ref = excluded.nomination_ref, tie_breaker = excluded.tie_breaker, official_totals = excluded.official_totals,
        status = excluded.status, quarantine_reason = excluded.quarantine_reason, source_url = excluded.source_url,
        source_modified_at = excluded.source_modified_at, kind = excluded.kind, updated_at = now(),
        -- A retry (force) keeps counting toward the cap; a new copy of the file starts over.
        quarantine_retries = case when ${!!options.force}::boolean then votes.quarantine_retries else 0 end`;
    await tx`delete from member_votes where vote_id = ${built.id}`;
    await tx`delete from election_votes where vote_id = ${built.id}`;
    if (built.rows.length > 0) {
      await tx`insert into member_votes ${tx(built.rows, "vote_id", "bioguide_id", "position", "raw_position", "party_at_vote", "caucus_at_vote", "state_at_vote")}`;
    }
    if (built.electionRows.length > 0) {
      await tx`insert into election_votes ${tx(built.electionRows, "vote_id", "bioguide_id", "candidate", "party_at_vote", "caucus_at_vote", "state_at_vote")}`;
    }
    await tx`
      insert into raw_payloads (source, key, hash, body) values (${source}, ${p.sourceUrl}, ${hash}, ${body})
      on conflict (source, key) do update set hash = excluded.hash, body = excluded.body, fetched_at = now()`;
    return status;
  }) as Promise<StoreOutcome>;
}

/** Records a Congress.gov cross-check result, quarantining on mismatch or lifting a mismatch quarantine. */
export async function recordCrossCheck(sql: Sql, voteIdValue: string, check: CrossCheck): Promise<void> {
  await sql.begin(async (tx) => {
    const [row] = await tx<{ reason: string | null }[]>`select quarantine_reason as reason from votes where id = ${voteIdValue} for update`;
    if (!row) return;
    const others = (row.reason ?? "").split("; ").filter((r) => r && !r.startsWith("Congress.gov disagrees"));
    if (check.status === "mismatch") others.push(`Congress.gov disagrees: ${check.detail ?? ""}`);
    await tx`
      update votes set
        official_totals = jsonb_set(coalesce(official_totals, '{}'::jsonb), '{congress_gov}', ${tx.json(check as unknown as postgres.JSONValue)}),
        status = ${others.length ? "quarantined" : "published"},
        quarantine_reason = ${others.length ? others.join("; ") : null},
        updated_at = now()
      where id = ${voteIdValue}`;
  });
}

/** Source payloads are only kept for recent votes, to stay well under the free 500 MB. */
export async function pruneRawPayloads(sql: Sql, keepDays = 14): Promise<number> {
  const rows = await sql`
    delete from raw_payloads r
    where r.source in ('house-clerk', 'senate')
      and exists (select 1 from votes v where v.source_url = r.key and v.voted_at < now() - make_interval(days => ${keepDays}))
    returning 1`;
  return rows.length;
}

-- Phase 2, PR 4: the hourly "resume backfill" schedule stops after three abandoned runs in a row.
-- Safe to re-run.
--
-- backfill_pending() looks past runs killed mid-way (the Actions timeout, a manual Cancel), so one
-- killed run doesn't end the resume chain. But if the three most recent backfill runs were all
-- killed, something keeps killing them (a hang, a runner problem), and resuming every hour would
-- only repeat it: the check now says nothing is pending until someone looks. Starting a backfill by
-- hand (Actions > Sync (backfill) > Run workflow) always runs, and once it ends the chain resumes
-- as before.

create or replace function backfill_pending(p_size_limit bigint)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  with runs as (
    select
      r.status,
      r.stop_reason,
      r.started_at,
      (r.status = 'running' and r.started_at < now() - interval '7 hours')
        or (r.status = 'failed' and coalesce(r.error, '') like 'abandoned:%') as abandoned
    from sync_runs r
    where r.job = 'backfill'
  ),
  latest as (
    select abandoned from runs order by started_at desc limit 3
  )
  select case
    when (select count(*) from latest where abandoned) >= 3 then false
    else coalesce((
      select r.status = 'partial' and (
        r.stop_reason in ('request_budget', 'hourly_quota', 'time_limit')
        or (r.stop_reason = 'size_limit' and pg_database_size(current_database()) < p_size_limit)
      )
      from runs r
      where not r.abandoned
      order by r.started_at desc
      limit 1
    ), false)
  end
$$;

revoke all on function backfill_pending(bigint) from public, anon, authenticated;

-- The hourly schedule resumes a backfill that Congress.gov stopped answering. Safe to re-run.
--
-- On Dec 7, 2026 (00:10 to 00:17 UTC) Congress.gov stopped answering for a few minutes. The
-- 30-minute sync failed once and recovered at its next run, but backfill run 42 failed on a
-- listing request that timed out on every retry. A failed backfill wasn't resumed, so it stayed
-- the latest backfill run and the nightly health check ("Latest run of each job") would fail every
-- night until someone started the backfill by hand.
--
-- Now the backfill stops cleanly when a request gets no answer (stop_reason 'source_unreachable',
-- packages/sync/src/jobs/backfill.ts), and backfill_pending() resumes it like a budget or time
-- stop. A backfill that already ended as failed with no answer (the timeout or network error
-- text) is resumed too, which covers run 42 and any other step that hits the same thing. The cursor
-- is saved after every page, so a resumed run picks up where the failed one stopped. Everything
-- else is as in 20261206000000: three abandoned runs in a row still stop the chain.

alter table sync_runs drop constraint if exists sync_runs_stop_reason_check;
alter table sync_runs add constraint sync_runs_stop_reason_check
  check (stop_reason is null or stop_reason in ('request_budget', 'hourly_quota', 'time_limit', 'size_limit', 'source_unreachable'));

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
      r.cursor,
      r.error,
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
      select (r.status = 'partial' and (
          r.stop_reason in ('request_budget', 'hourly_quota', 'time_limit', 'source_unreachable')
          or (r.stop_reason = 'size_limit' and pg_database_size(current_database()) < p_size_limit)
        ))
        -- Failed because Congress.gov didn't answer (Node's timeout and network error messages).
        or (r.status = 'failed' and (
          coalesce(r.error, '') like '%aborted due to timeout%'
          or coalesce(r.error, '') like '%fetch failed%'
        ))
      from runs r
      where not r.abandoned
      order by r.started_at desc
      limit 1
    ), false)
    or coalesce((
      select r.abandoned and coalesce(r.cursor ->> 'stage', '') = 'bills'
      from runs r
      order by r.started_at desc
      limit 1
    ), false)
  end
$$;

revoke all on function backfill_pending(bigint) from public, anon, authenticated;

-- Phase 2, PR 3: a shared Congress.gov request ledger, a database size guard, and the
-- bookkeeping the hourly "resume backfill" schedule reads. Safe to re-run.

-- ---------------------------------------------------------------------------
-- Request ledger. The Congress.gov key allows 5,000 requests an hour. Every sync job takes
-- requests from this table in small chunks, so jobs running side by side (the bill backfill
-- and the 30-minute sync) can't spend more than that between them.
-- One row per UTC hour and job; rows older than three days are deleted as new ones arrive.
-- ---------------------------------------------------------------------------

create table if not exists api_requests (
  hour timestamptz not null,               -- start of the UTC hour
  job  text not null check (char_length(job) between 1 and 40),
  used integer not null default 0 check (used >= 0),
  primary key (hour, job)
);

alter table api_requests enable row level security;
revoke all on api_requests from anon, authenticated;

-- Grants up to p_n requests to p_job for the current UTC hour, keeping the job under p_job_cap
-- and all jobs together under p_total_cap. Returns how many were granted: 0 when either cap is
-- spent. Callers serialize on a transaction-level advisory lock, so two jobs asking at the same
-- moment can't both read the same total and overshoot it.
create or replace function take_api_requests(p_job text, p_n int, p_job_cap int, p_total_cap int default 5000)
returns int
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_hour    timestamptz := date_trunc('hour', now(), 'UTC');
  v_job     int;
  v_total   int;
  v_granted int;
begin
  if p_job is null or p_n is null or p_n <= 0 then
    return 0;
  end if;

  perform pg_advisory_xact_lock(hashtext('take_api_requests'));

  select coalesce(sum(used), 0)::int into v_total from api_requests where hour = v_hour;
  select coalesce(max(used), 0)::int into v_job from api_requests where hour = v_hour and job = p_job;

  v_granted := greatest(0, least(p_n, coalesce(p_job_cap, 0) - v_job, coalesce(p_total_cap, 0) - v_total));

  if v_granted > 0 then
    insert into api_requests as a (hour, job, used) values (v_hour, p_job, v_granted)
      on conflict (hour, job) do update set used = a.used + excluded.used;
  end if;

  delete from api_requests where hour < v_hour - interval '3 days';

  return v_granted;
end;
$$;

revoke all on function take_api_requests(text, int, int, int) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Size guard. The free plan allows 500 MB; the backfill stops at 430 MB (see packages/sync).
-- ---------------------------------------------------------------------------

create or replace function database_size_bytes()
returns bigint
language sql
stable
set search_path = public, pg_temp
as $$ select pg_database_size(current_database()) $$;

revoke all on function database_size_bytes() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Why a run stopped early, and a small summary of what it did. Neither is readable by
-- visitors (the site's grant on sync_runs names its columns).
--   stop_reason: request_budget, hourly_quota, time_limit, size_limit (null when it didn't stop early)
-- ---------------------------------------------------------------------------

alter table sync_runs add column if not exists stop_reason text
  check (stop_reason is null or stop_reason in ('request_budget', 'hourly_quota', 'time_limit', 'size_limit'));
alter table sync_runs add column if not exists summary jsonb;

-- True when the hourly "resume backfill" schedule should start a backfill: the latest backfill
-- run stopped part way on its request budget, the hourly quota or its time limit. A run that
-- stopped at the size limit counts only once the database is back under p_size_limit (say, after
-- the maintenance workflow). A run still going, a finished one, or one that failed or skipped
-- files, isn't pending.
-- Runs killed mid-way (the Actions timeout, a manual Cancel) are looked past, whether they're
-- still marked 'running' 7 hours on or failStaleRuns() has since marked them failed with an
-- 'abandoned:' error, so a killed run doesn't end the resume chain.
create or replace function backfill_pending(p_size_limit bigint)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce((
    select r.status = 'partial' and (
      r.stop_reason in ('request_budget', 'hourly_quota', 'time_limit')
      or (r.stop_reason = 'size_limit' and pg_database_size(current_database()) < p_size_limit)
    )
    from sync_runs r
    where r.job = 'backfill'
      and not (r.status = 'running' and r.started_at < now() - interval '7 hours')
      and not (r.status = 'failed' and coalesce(r.error, '') like 'abandoned:%')
    order by r.started_at desc
    limit 1
  ), false)
$$;

revoke all on function backfill_pending(bigint) from public, anon, authenticated;

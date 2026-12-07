-- Resume the backfill from the database timer, and after a failed run too. Safe to re-run.
--
-- 1. A failed run now resumes. On Dec 6, 2026 a backfill run failed when Congress.gov stopped
--    answering ("The operation was aborted due to timeout", after the client's own retries) two
--    thirds of the way through the House bills. A failed run wasn't pending, so nothing resumed it
--    and 30 bills stayed missing. The bill pass saves its cursor after every page, so a run that
--    failed during the bills (cursor stage 'bills') can pick up where it stopped. Three failed runs
--    in a row (abandoned or not) still stop the chain, as three abandoned ones did before: something
--    keeps failing, and resuming every hour would only repeat it.
--
-- 2. The timer resumes it. GitHub's hourly schedule for the backfill barely fires for this
--    repository, like its other schedules (see 20261216000000_sync_timer.sql). At minute 53 of each
--    hour the timer asks backfill_pending() itself and, only when a backfill is pending, starts the
--    "Sync (backfill)" workflow. It must ask first: a started (workflow_dispatch) backfill always
--    runs. Minute 53 is off GitHub's own :23, so the two don't start runs in the same minute; a run
--    in progress means nothing is pending. The timer starts it with resume=true, so the workflow
--    asks backfill_pending() again with its own size limit (SYNC_SIZE_LIMIT_MB), skips the run
--    while SYNC_ENABLED is unset, and skips it while another backfill run is queued or running.
--    The timer's own check uses the default size limit, 430 MB: with SYNC_SIZE_LIMIT_MB set higher,
--    a size stop resumes from GitHub's schedule only; set lower, the workflow's check turns the
--    timer's start away.
--
-- A run that fails before it saves a cursor (a database error at its start) has none, so the chain
-- ends there, as any failure did before; starting a backfill by hand picks up the saved cursor.
-- Failures resume hourly, so the cap of three ends the chain after an outage of two or three hours.
--
-- Postgres without pg_cron, pg_net or Vault (CI) gets only part 1.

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
      (r.status = 'running' and r.started_at < now() - interval '7 hours')
        or (r.status = 'failed' and coalesce(r.error, '') like 'abandoned:%') as abandoned
    from sync_runs r
    where r.job = 'backfill'
  ),
  latest as (
    select status, abandoned from runs order by started_at desc limit 3
  )
  select case
    when (select count(*) from latest where abandoned or status = 'failed') >= 3 then false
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
    or coalesce((
      select (r.abandoned or r.status = 'failed') and coalesce(r.cursor ->> 'stage', '') = 'bills'
      from runs r
      order by r.started_at desc
      limit 1
    ), false)
  end
$$;
revoke all on function backfill_pending(bigint) from public, anon, authenticated;

do $migration$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron')
     or not exists (select 1 from pg_available_extensions where name = 'pg_net')
     or not exists (select 1 from pg_namespace where nspname = 'vault') then
    raise notice 'pg_cron, pg_net or Vault is not available here; the backfill timer is not set up';
    return;
  end if;

  create extension if not exists pg_net with schema extensions;
  create extension if not exists pg_cron;
  create schema if not exists sync_timer;
  revoke all on schema sync_timer from public;

  -- As in 20261216000000_sync_timer.sql, with the backfill workflow added to the allowed list.
  execute $fn$
    create or replace function sync_timer.dispatch(workflow text)
    returns bigint
    language plpgsql
    security definer
    set search_path = ''
    as $body$
    declare
      token text;
    begin
      if workflow not in ('sync-incremental.yml', 'sync-nightly.yml', 'sync-backfill.yml') then
        raise exception 'sync_timer.dispatch: unknown workflow %', workflow;
      end if;
      select decrypted_secret into token from vault.decrypted_secrets where name = 'github_dispatch_token';
      if token is null or btrim(token) = '' then
        return null;  -- no token stored yet: nothing to do
      end if;
      return net.http_post(
        url := 'https://api.github.com/repos/rrosado-1/congress-in-data/actions/workflows/' || workflow || '/dispatches',
        body := case when workflow = 'sync-backfill.yml'
          then jsonb_build_object('ref', 'main', 'inputs', jsonb_build_object('resume', 'true'))
          else jsonb_build_object('ref', 'main') end,
        headers := jsonb_build_object(
          'Authorization', 'Bearer ' || btrim(token),
          'Accept', 'application/vnd.github+json',
          'X-GitHub-Api-Version', '2022-11-28',
          'User-Agent', 'congress-in-data-sync-timer',
          'Content-Type', 'application/json'
        ),
        timeout_milliseconds := 10000
      );
    end;
    $body$
  $fn$;
  revoke all on function sync_timer.dispatch(text) from public, anon, authenticated;

  -- Starts the backfill only when one is pending (430 MB: the workflow's default size limit).
  execute $fn$
    create or replace function sync_timer.resume_backfill()
    returns bigint
    language plpgsql
    security definer
    set search_path = ''
    as $body$
    begin
      if not public.backfill_pending((430::bigint * 1048576)) then
        return null;
      end if;
      return sync_timer.dispatch('sync-backfill.yml');
    end;
    $body$
  $fn$;
  revoke all on function sync_timer.resume_backfill() from public, anon, authenticated;
  revoke all on schema sync_timer from anon, authenticated;

  perform cron.schedule('sync-backfill-resume', '53 * * * *', $$select sync_timer.resume_backfill()$$);
end
$migration$;

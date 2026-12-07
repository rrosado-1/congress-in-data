-- Asserts that backfill_pending() resumes a backfill Congress.gov stopped answering, and nothing
-- else new (run by CI's migrations job). Everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

delete from sync_runs;

do $$
begin
  -- A clean stop on no answer is pending.
  insert into sync_runs (job, started_at, finished_at, status, stop_reason, error)
    values ('backfill', now() - interval '5 hours', now() - interval '4 hours', 'partial', 'source_unreachable', 'Congress.gov didn''t answer');
  if not backfill_pending(1e12::bigint) then raise exception 'source_unreachable stop should be pending'; end if;

  -- A run that failed on a timeout before this change is pending too ...
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('backfill', now() - interval '3 hours', now() - interval '2 hours', 'failed', 'The operation was aborted due to timeout');
  if not backfill_pending(1e12::bigint) then raise exception 'a backfill failed on a timeout should be pending'; end if;

  -- ... and so is one that failed on a network error.
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('backfill', now() - interval '90 minutes', now() - interval '1 hour', 'failed', 'fetch failed');
  if not backfill_pending(1e12::bigint) then raise exception 'a backfill failed on a network error should be pending'; end if;

  -- Any other failure still ends the chain.
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('backfill', now() - interval '30 minutes', now(), 'failed', 'duplicate key value violates unique constraint');
  if backfill_pending(1e12::bigint) then raise exception 'another failure must not be resumed'; end if;

  -- So does a finished pass.
  insert into sync_runs (job, started_at, finished_at, status)
    values ('backfill', now() - interval '10 minutes', now(), 'succeeded');
  if backfill_pending(1e12::bigint) then raise exception 'a succeeded run: nothing pending'; end if;

  -- Other jobs' timeouts never count.
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('incremental', now(), now(), 'failed', 'The operation was aborted due to timeout');
  if backfill_pending(1e12::bigint) then raise exception 'other jobs'' failures must not count'; end if;
end $$;

-- Twelve no-answer runs in a row stop the chain (it would otherwise resume every hour for good);
-- eleven still resume, and an abandoned run in between doesn't count either way.
do $$
begin
  delete from sync_runs;
  for i in 1..11 loop
    insert into sync_runs (job, started_at, finished_at, status, stop_reason)
      values ('backfill', now() - make_interval(hours => 30 - i), now() - make_interval(hours => 30 - i), 'partial', 'source_unreachable');
  end loop;
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('backfill', now() - interval '18 hours 30 minutes', now() - interval '18 hours', 'failed', 'abandoned: still marked running 7 hours after it started');
  if not backfill_pending(1e12::bigint) then raise exception 'eleven no-answer runs should still be pending'; end if;

  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('backfill', now() - interval '1 hour', now(), 'failed', 'fetch failed');
  if backfill_pending(1e12::bigint) then raise exception 'twelve no-answer runs in a row must stop the chain'; end if;

  -- A run started by hand that gets through breaks the streak.
  insert into sync_runs (job, started_at, finished_at, status, stop_reason)
    values ('backfill', now() - interval '5 minutes', now(), 'partial', 'request_budget');
  if not backfill_pending(1e12::bigint) then raise exception 'a budget stop after the streak should be pending'; end if;
end $$;

-- An unknown stop reason is still refused.
do $$
begin
  begin
    insert into sync_runs (job, started_at, status, stop_reason) values ('backfill', now(), 'partial', 'made_up');
    raise exception 'an unknown stop_reason was accepted';
  exception when check_violation then null;
  end;
end $$;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if has_function_privilege(r, 'backfill_pending(bigint)', 'execute') then raise exception '% can execute backfill_pending', r; end if;
  end loop;
end $$;

rollback;
\echo 'backfill source unreachable: ok'

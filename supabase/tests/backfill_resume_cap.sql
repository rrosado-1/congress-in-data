-- Asserts that backfill_pending() stops resuming after three abandoned runs in a row
-- (run by CI's migrations job). Everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

delete from sync_runs;

do $$
begin
  -- A run that stopped on its time limit is pending ...
  insert into sync_runs (job, started_at, finished_at, status, stop_reason)
    values ('backfill', now() - interval '5 hours', now() - interval '4 hours', 'partial', 'time_limit');
  if not backfill_pending(1e12::bigint) then raise exception 'time_limit stop should be pending'; end if;

  -- ... and stays pending past one and two abandoned runs (one marked failed, one still 'running' 8 hours on).
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('backfill', now() - interval '3 hours', now() - interval '2 hours', 'failed', 'abandoned: still marked running 7 hours after it started');
  if not backfill_pending(1e12::bigint) then raise exception 'one abandoned run must not end the resume chain'; end if;
  insert into sync_runs (job, started_at, status) values ('backfill', now() - interval '8 hours', 'running');
  update sync_runs set started_at = now() - interval '150 minutes' where status = 'running';
  -- started 150 minutes ago is not abandoned yet: a run in progress means nothing to resume.
  if backfill_pending(1e12::bigint) then raise exception 'a backfill running now: nothing pending'; end if;
  update sync_runs set started_at = now() - interval '8 hours' where status = 'running';
  -- Now it's the oldest row and abandoned; the latest three are abandoned, partial, abandoned.
  if not backfill_pending(1e12::bigint) then raise exception 'two abandoned runs (not in a row at the head) must not end the chain'; end if;

  -- Three abandoned runs in a row, most recent first: stop resuming.
  delete from sync_runs where status = 'running';
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('backfill', now() - interval '90 minutes', now() - interval '1 hour', 'failed', 'abandoned: still marked running 7 hours after it started');
  if not backfill_pending(1e12::bigint) then raise exception 'two abandoned runs in a row: still pending'; end if;
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('backfill', now() - interval '30 minutes', now(), 'failed', 'abandoned: still marked running 7 hours after it started');
  if backfill_pending(1e12::bigint) then raise exception 'three abandoned runs in a row: the schedule should stop resuming'; end if;

  -- A run started by hand that stops on its budget restarts the chain.
  insert into sync_runs (job, started_at, finished_at, status, stop_reason)
    values ('backfill', now() - interval '10 minutes', now(), 'partial', 'request_budget');
  if not backfill_pending(1e12::bigint) then raise exception 'a new partial run after the abandoned ones should be pending'; end if;

  -- Other jobs never count toward the three.
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('incremental', now(), now(), 'failed', 'abandoned: x'), ('incremental', now(), now(), 'failed', 'abandoned: y'),
           ('nightly', now(), now(), 'failed', 'abandoned: z');
  if not backfill_pending(1e12::bigint) then raise exception 'other jobs'' abandoned runs must not count'; end if;
end $$;

-- Still out of visitors' reach after the replace.
do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if has_function_privilege(r, 'backfill_pending(bigint)', 'execute') then raise exception '% can execute backfill_pending', r; end if;
  end loop;
end $$;

rollback;
\echo 'backfill resume cap: ok'

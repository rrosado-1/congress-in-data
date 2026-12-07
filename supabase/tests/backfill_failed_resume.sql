-- Asserts that backfill_pending() resumes a backfill that failed during the bill pass, and stops
-- after three failed runs in a row (run by CI's migrations job). Everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

delete from sync_runs;

do $$
begin
  -- A run that failed during the bills (its cursor is saved after every page) is pending.
  insert into sync_runs (job, started_at, finished_at, status, error, cursor)
    values ('backfill', now() - interval '5 hours', now() - interval '4 hours', 'failed',
            'The operation was aborted due to timeout', '{"stage": "bills", "congress": 119, "offset": 0}');
  if not backfill_pending(1e12::bigint) then raise exception 'a run that failed during the bills should be pending'; end if;

  -- A run that failed before the bills (votes stage, or no cursor) is not.
  delete from sync_runs;
  insert into sync_runs (job, started_at, finished_at, status, error, cursor)
    values ('backfill', now() - interval '5 hours', now() - interval '4 hours', 'failed', 'boom', '{"stage": "votes-done"}');
  if backfill_pending(1e12::bigint) then raise exception 'a run that failed before the bills is not pending'; end if;
  insert into sync_runs (job, started_at, finished_at, status, error)
    values ('backfill', now() - interval '3 hours', now() - interval '2 hours', 'failed', 'boom');
  if backfill_pending(1e12::bigint) then raise exception 'a failed run with no cursor is not pending'; end if;

  -- A finished pass (stage bills-done) is not pending, failed or not.
  delete from sync_runs;
  insert into sync_runs (job, started_at, finished_at, status, error, cursor)
    values ('backfill', now() - interval '5 hours', now() - interval '4 hours', 'failed', 'boom', '{"stage": "bills-done"}');
  if backfill_pending(1e12::bigint) then raise exception 'a finished pass is not pending'; end if;

  -- Two failed bill runs in a row: still pending. A third, mixed with an abandoned one: stop.
  delete from sync_runs;
  insert into sync_runs (job, started_at, finished_at, status, error, cursor)
    values ('backfill', now() - interval '5 hours', now() - interval '4 hours', 'failed', 'timeout', '{"stage": "bills"}'),
           ('backfill', now() - interval '3 hours', now() - interval '2 hours', 'failed', 'timeout', '{"stage": "bills"}');
  if not backfill_pending(1e12::bigint) then raise exception 'two failed runs in a row: still pending'; end if;
  insert into sync_runs (job, started_at, finished_at, status, error, cursor)
    values ('backfill', now() - interval '1 hour', now(), 'failed', 'abandoned: still marked running 7 hours after it started', '{"stage": "bills"}');
  if backfill_pending(1e12::bigint) then raise exception 'three failed runs in a row: the chain should stop'; end if;

  -- A run that stops cleanly restarts the chain.
  insert into sync_runs (job, started_at, finished_at, status, stop_reason, cursor)
    values ('backfill', now() - interval '10 minutes', now(), 'partial', 'time_limit', '{"stage": "bills"}');
  if not backfill_pending(1e12::bigint) then raise exception 'a partial run after the failures should be pending'; end if;

  -- A run in progress: nothing pending.
  insert into sync_runs (job, started_at, status, cursor) values ('backfill', now(), 'running', '{"stage": "bills"}');
  if backfill_pending(1e12::bigint) then raise exception 'a backfill running now: nothing pending'; end if;
end $$;

rollback;
\echo 'backfill failed resume: ok'

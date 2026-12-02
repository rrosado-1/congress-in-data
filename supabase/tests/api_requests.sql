-- Asserts the request ledger and size helpers after migrations (run by CI's migrations job).
-- Each check raises an exception on failure; everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

delete from api_requests;

do $$
declare
  g int;
begin
  -- Grants up to the job's cap, in pieces.
  g := take_api_requests('backfill', 50, 120, 200);
  if g <> 50 then raise exception 'expected 50, got %', g; end if;
  g := take_api_requests('backfill', 50, 120, 200);
  if g <> 50 then raise exception 'expected 50, got %', g; end if;
  g := take_api_requests('backfill', 50, 120, 200);
  if g <> 20 then raise exception 'job cap: expected 20, got %', g; end if;
  g := take_api_requests('backfill', 50, 120, 200);
  if g <> 0 then raise exception 'job cap spent: expected 0, got %', g; end if;

  -- Another job has its own cap, but shares the total.
  g := take_api_requests('incremental', 100, 1000, 200);
  if g <> 80 then raise exception 'total cap: expected 80, got %', g; end if;
  g := take_api_requests('nightly', 10, 100, 200);
  if g <> 0 then raise exception 'total cap spent: expected 0, got %', g; end if;

  -- Nonsense asks get nothing.
  if take_api_requests('nightly', 0, 100, 5000) <> 0 then raise exception 'n = 0 should grant 0'; end if;
  if take_api_requests('nightly', -5, 100, 5000) <> 0 then raise exception 'negative n should grant 0'; end if;

  if (select sum(used) from api_requests) <> 200 then raise exception 'ledger total should be 200'; end if;
  if (select count(distinct hour) from api_requests) <> 1 then raise exception 'one hour expected'; end if;
  if (select min(hour) from api_requests) <> date_trunc('hour', now(), 'UTC') then raise exception 'hour should be the current UTC hour'; end if;
end $$;

-- Old hours are pruned when new requests are taken.
insert into api_requests (hour, job, used) values (date_trunc('hour', now(), 'UTC') - interval '4 days', 'backfill', 7);
do $$
begin
  perform take_api_requests('nightly', 1, 100, 5000);
  if exists (select 1 from api_requests where hour < now() - interval '3 days') then
    raise exception 'old ledger rows were not pruned';
  end if;
end $$;

-- Sizes and the resume check.
do $$
begin
  if database_size_bytes() <= 0 then raise exception 'database_size_bytes() should be positive'; end if;

  delete from sync_runs;
  if backfill_pending(1e12::bigint) then raise exception 'no runs: nothing pending'; end if;

  insert into sync_runs (job, started_at, finished_at, status) values ('backfill', now() - interval '2 days', now() - interval '2 days', 'succeeded');
  if backfill_pending(1e12::bigint) then raise exception 'finished backfill: nothing pending'; end if;

  insert into sync_runs (job, started_at, finished_at, status, error) values ('backfill', now() - interval '1 day', now() - interval '1 day', 'partial', 'skipped after repeated errors');
  if backfill_pending(1e12::bigint) then raise exception 'partial without a stop reason (skipped files) is not pending'; end if;

  insert into sync_runs (job, started_at, finished_at, status, stop_reason) values ('backfill', now() - interval '3 hours', now() - interval '2 hours', 'partial', 'time_limit');
  if not backfill_pending(1e12::bigint) then raise exception 'time_limit stop should be pending'; end if;

  -- A run left running by a killed job long ago doesn't hide the pending one ...
  insert into sync_runs (job, started_at, status) values ('backfill', now() - interval '150 minutes', 'running');
  update sync_runs set started_at = now() - interval '8 hours' where status = 'running';
  insert into sync_runs (job, started_at, finished_at, status, stop_reason) values ('backfill', now() - interval '1 hour', now() - interval '50 minutes', 'partial', 'hourly_quota');
  if not backfill_pending(1e12::bigint) then raise exception 'hourly_quota stop should be pending'; end if;

  -- ... but one running now means nothing to resume.
  insert into sync_runs (job, started_at, status) values ('backfill', now() - interval '10 minutes', 'running');
  if backfill_pending(1e12::bigint) then raise exception 'a running backfill: nothing pending'; end if;
  delete from sync_runs where status = 'running' and started_at > now() - interval '1 hour';

  -- Other jobs don't count.
  insert into sync_runs (job, started_at, finished_at, status) values ('incremental', now(), now(), 'succeeded');
  if not backfill_pending(1e12::bigint) then raise exception 'incremental runs must not affect the backfill check'; end if;

  -- Stopped at the size limit: pending only once the database is under the limit again.
  insert into sync_runs (job, started_at, finished_at, status, stop_reason) values ('backfill', now() - interval '1 minute', now(), 'partial', 'size_limit');
  if backfill_pending(1::bigint) then raise exception 'size_limit stop over the limit should not be pending'; end if;
  if not backfill_pending(1e12::bigint) then raise exception 'size_limit stop under the limit should be pending'; end if;
end $$;

-- Visitors can't call any of it.
set local role anon;
do $$
begin
  perform take_api_requests('x', 1, 1, 1);
  raise exception 'anon could call take_api_requests';
exception when insufficient_privilege then null;
end $$;
do $$
begin
  perform database_size_bytes();
  raise exception 'anon could call database_size_bytes';
exception when insufficient_privilege then null;
end $$;
do $$
begin
  perform backfill_pending(1);
  raise exception 'anon could call backfill_pending';
exception when insufficient_privilege then null;
end $$;
do $$
begin
  perform 1 from api_requests;
  raise exception 'anon could read api_requests';
exception when insufficient_privilege then null;
end $$;
reset role;

set local role authenticated;
do $$
begin
  perform take_api_requests('x', 1, 1, 1);
  raise exception 'authenticated could call take_api_requests';
exception when insufficient_privilege then null;
end $$;
reset role;

rollback;
\echo 'request ledger: ok'

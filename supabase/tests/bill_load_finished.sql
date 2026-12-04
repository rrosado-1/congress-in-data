-- Asserts bill_load_finished() after migrations (run by CI's migrations job): visitors can call it
-- but still can't read sync_runs.cursor, and once a pass of a Congress has started it is false until
-- a pass reached 'bills-done'. Everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if not has_function_privilege(r, 'bill_load_finished(int)', 'execute') then raise exception '% cannot call bill_load_finished', r; end if;
    if has_column_privilege(r, 'sync_runs', 'cursor', 'select') then raise exception '% can read sync_runs.cursor', r; end if;
  end loop;
  if (select not prosecdef from pg_proc where oid = 'bill_load_finished(int)'::regprocedure) then
    raise exception 'bill_load_finished should be security definer';
  end if;
end $$;

delete from sync_runs where job = 'backfill';
do $$ begin if not bill_load_finished(999) then raise exception 'unfinished before any pass started'; end if; end $$;
insert into sync_runs (job, status, cursor) values ('backfill', 'partial', '{"congress": 999, "stage": "bills", "offset": 0}');
do $$ begin if bill_load_finished(999) then raise exception 'finished while a pass is under way'; end if; end $$;
insert into sync_runs (job, status, cursor) values ('backfill', 'partial', '{"congress": 999, "stage": "bills-done", "offset": 0}');
do $$ begin if not bill_load_finished(999) then raise exception 'not finished after a pass ended partial'; end if; end $$;
set local role anon;
do $$ begin if not bill_load_finished(999) then raise exception 'anon sees a different answer'; end if; end $$;
reset role;

rollback;

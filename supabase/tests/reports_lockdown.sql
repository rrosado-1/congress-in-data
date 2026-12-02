-- Asserts the corrections form's lockdown after migrations (run by CI's migrations job).
-- Each check raises an exception on failure; everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

-- The guard trigger is in place.
do $$
begin
  if not exists (
    select 1 from pg_trigger
    where tgname = 'data_reports_guard' and tgrelid = 'public.data_reports'::regclass and not tgisinternal and tgenabled <> 'D'
  ) then
    raise exception 'trigger data_reports_guard is missing or disabled on data_reports';
  end if;
end $$;

-- Visitors' roles hold no insert privilege on the table, whatever the trigger would say ...
do $$
begin
  if has_table_privilege('anon', 'data_reports', 'insert') or has_table_privilege('authenticated', 'data_reports', 'insert')
     or has_any_column_privilege('anon', 'data_reports', 'insert') or has_any_column_privilege('authenticated', 'data_reports', 'insert') then
    raise exception 'anon or authenticated can insert into data_reports';
  end if;
end $$;

-- ... and an insert as either role is refused.
set local role anon;
do $$
begin
  insert into data_reports (page_path, message) values ('/', 'anon insert');
  raise exception 'anon was able to insert into data_reports';
exception when insufficient_privilege then
  null;
end $$;
reset role;

set local role authenticated;
do $$
begin
  insert into data_reports (page_path, message) values ('/', 'authenticated insert');
  raise exception 'authenticated was able to insert into data_reports';
exception when insufficient_privilege then
  null;
end $$;
reset role;

-- Per-visitor cap: 5 an hour for one client hash, then refused.
do $$
begin
  for i in 1..5 loop
    insert into data_reports (page_path, message, client_hash) values ('/', 'visitor ' || i, 'ci-visitor');
  end loop;
  begin
    insert into data_reports (page_path, message, client_hash) values ('/', 'visitor 6', 'ci-visitor');
    raise exception 'the 6th report from one visitor in an hour was accepted';
  exception when raise_exception then
    if sqlerrm not like 'data_reports: visitor limit reached%' then raise; end if;
  end;
end $$;

-- Overall cap: 200 an hour (5 are already in), then refused.
do $$
begin
  for i in 6..200 loop
    insert into data_reports (page_path, message) values ('/', 'report ' || i);
  end loop;
  begin
    insert into data_reports (page_path, message) values ('/', 'report 201');
    raise exception 'the 201st report in an hour was accepted';
  exception when raise_exception then
    if sqlerrm not like 'data_reports: hourly limit reached%' then raise; end if;
  end;
end $$;

rollback;
\echo 'reports lockdown: ok'

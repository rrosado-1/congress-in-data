-- Asserts the committee tables after migrations (run by CI's migrations job): visitors read them and
-- can't write, codes and stints keep their shape, a Congress's names can be written in any order,
-- committee_bill_counts counts seeded bills as its definition says, and applying the migration again
-- keeps every row and privilege. The sync's stint logic is tested in packages/sync/test/committees-*.
-- Each check raises an exception on failure; everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

-- Privileges: select only, row-level security on the tables, the view runs as the visitor.
do $$
declare
  r text;
  t text;
  p text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    foreach t in array array['committees', 'committee_congresses', 'committee_members', 'committee_snapshots', 'committee_bill_counts'] loop
      if not has_table_privilege(r, t, 'select') then raise exception '% cannot read %', r, t; end if;
      foreach p in array array['insert', 'update', 'delete', 'truncate', 'references', 'trigger'] loop
        if has_table_privilege(r, t, p) then raise exception '% has % on %', r, p, t; end if;
      end loop;
    end loop;
  end loop;
  foreach t in array array['committees', 'committee_congresses', 'committee_members', 'committee_snapshots'] loop
    if (select not relrowsecurity from pg_class where oid = ('public.' || t)::regclass) then
      raise exception 'row-level security is off on %', t;
    end if;
    if not exists (select 1 from pg_policies where tablename = t and policyname = 'public read' and cmd = 'SELECT') then
      raise exception '% has no public read policy', t;
    end if;
  end loop;
  if not exists (select 1 from pg_class where relname = 'committee_bill_counts' and 'security_invoker=true' = any(reloptions)) then
    raise exception 'committee_bill_counts should be security_invoker';
  end if;
  if not exists (select 1 from pg_indexes where tablename = 'bill_committees' and indexname = 'bill_committees_code_date_idx') then
    raise exception 'bill_committees needs its (committee_code, activity_date desc) index';
  end if;
  if not exists (select 1 from pg_indexes where tablename = 'committee_members' and indexname = 'committee_members_member_idx') then
    raise exception 'committee_members needs its member index';
  end if;
  if exists (select 1 from information_schema.columns where table_name = 'committee_members' and column_name = 'as_of') then
    raise exception 'committee_members still has Phase 0''s as_of';
  end if;
end $$;

-- Two members, a committee with a subcommittee in Congress 999, and a Senate committee.
insert into members (bioguide_id, first_name, last_name, full_name) values
  ('Z000001', 'Ada', 'Zed', 'Ada Zed'), ('Z000002', 'Bo', 'Zed', 'Bo Zed');

-- A Congress's names can go in any order: the subcommittee before its committee.
insert into committees (code, chamber, name, parent_code) values
  ('zzju00', 'house', 'Judiciary', null),
  ('zzju01', 'house', 'Courts', 'zzju00'),
  ('zsfi00', 'senate', 'Finance', null);
insert into committee_congresses (congress, code, chamber, name, type, parent_code, name_source) values
  (999, 'zzju01', 'house', 'Courts Subcommittee', 'Subcommittee', 'zzju00', 'congress_gov');
insert into committee_congresses (congress, code, chamber, name, type, parent_code, name_source) values
  (999, 'zzju00', 'house', 'Judiciary Committee', 'Standing', null, 'congress_gov'),
  (999, 'zsfi00', 'senate', 'Committee on Finance', null, null, 'congress_legislators');
set constraints committee_congresses_parent_fkey immediate;

do $$
begin
  if (select is_current from committees where code = 'zzju00') is not true then raise exception 'committees.is_current should default to true'; end if;

  begin
    insert into committees (code, chamber, name) values ('ZZJU00', 'house', 'Upper case');
    raise exception 'an upper-case code was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into committees (code, chamber, name) values ('zzju0', 'house', 'Short');
    raise exception 'a five-character code was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into committee_congresses (congress, code, chamber, name, name_source) values (999, 'zsfi00', 'senate', 'Again', 'wikipedia');
    raise exception 'an unknown name source was accepted';
  exception when check_violation or unique_violation then null;
  end;

  -- A subcommittee whose committee has no row in the same Congress fails at commit (checked now).
  begin
    insert into committee_congresses (congress, code, chamber, name, parent_code, name_source)
      values (998, 'zzju01', 'house', 'Courts', 'zzju00', 'congress_gov');
    set constraints committee_congresses_parent_fkey immediate;
    raise exception 'a subcommittee without its committee in that Congress was accepted';
  exception when foreign_key_violation then null;
  end;
end $$;

-- Stints: Ada on the committee twice (she left and came back), Bo on the subcommittee.
insert into committee_members (congress, committee_code, bioguide_id, side, rank, title, first_seen, last_seen) values
  (999, 'zzju00', 'Z000001', 'majority', 1, 'chair', '2031-01-20', '2031-03-01'),
  (999, 'zzju00', 'Z000001', 'majority', 2, null, '2031-04-10', '2031-06-30'),
  (999, 'zzju01', 'Z000002', 'minority', null, 'ex_officio', '2031-01-20', '2031-06-30');
insert into committee_snapshots (congress, read_on, committees, members, assignments, file_hash) values
  (999, '2031-06-30', 2, 2, 2, repeat('a', 64));

do $$
begin
  begin
    insert into committee_members (congress, committee_code, bioguide_id, side, first_seen, last_seen)
      values (999, 'zzju00', 'Z000002', 'both', '2031-01-20', '2031-01-20');
    raise exception 'an unknown side was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into committee_members (congress, committee_code, bioguide_id, side, title, first_seen, last_seen)
      values (999, 'zzju00', 'Z000002', 'minority', 'Chairman', '2031-01-20', '2031-01-20');
    raise exception 'a title as the roster spells it was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into committee_members (congress, committee_code, bioguide_id, side, first_seen, last_seen)
      values (999, 'zzju00', 'Z000002', 'minority', '2031-02-01', '2031-01-20');
    raise exception 'a stint ending before it starts was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into committee_members (congress, committee_code, bioguide_id, side, first_seen, last_seen)
      values (999, 'zzju00', 'Z000002', 'minority', '2031-01-20', '2031-01-20'),
             (999, 'zzju00', 'Z000002', 'minority', '2031-01-20', '2031-02-20');
    raise exception 'two stints starting the same day were accepted';
  exception when unique_violation then null;
  end;
  begin
    insert into committee_members (congress, committee_code, bioguide_id, side, first_seen, last_seen)
      values (998, 'zzju00', 'Z000002', 'minority', '2029-01-20', '2029-01-20');
    raise exception 'a stint on a committee with no name in that Congress was accepted';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into committee_members (congress, committee_code, bioguide_id, side, first_seen, last_seen)
      values (999, 'zzju00', 'Z009999', 'minority', '2031-01-20', '2031-01-20');
    raise exception 'a stint for a member not in members was accepted';
  exception when foreign_key_violation then null;
  end;
end $$;

-- Bills of Congress 999 at various stages, and their committee activity.
insert into bills (id, congress, bill_type, number, status_stage) values
  ('999-hr-1', 999, 'hr', 1, 'referred'),
  ('999-hr-2', 999, 'hr', 2, 'reported'),
  ('999-hr-3', 999, 'hr', 3, 'passed_one_chamber'),
  ('999-hr-4', 999, 'hr', 4, 'became_law'),
  ('999-hr-5', 999, 'hr', 5, 'failed'),
  ('999-hres-6', 999, 'hres', 6, 'agreed_to'),
  ('998-hr-7', 998, 'hr', 7, 'became_law'),
  ('999-s-8', 999, 's', 8, 'veto_overridden');
insert into bill_committees (bill_id, committee_code, activity, activity_date) values
  ('999-hr-1', 'zzju00', 'Referred to', '2031-01-10'),
  ('999-hr-2', 'zzju00', 'Referred to', '2031-01-10'),
  ('999-hr-2', 'zzju00', 'Markup by', '2031-02-10'),
  ('999-hr-2', 'zzju00', 'Markup by', '2031-02-11'),         -- two markups, one bill
  ('999-hr-2', 'zzju00', 'Reported by', '2031-03-10'),
  ('999-hr-2', 'zzju01', 'Hearings by (subcommittee)', '2031-02-01'),
  ('999-hr-3', 'zzju00', 'Referred to', '2031-01-12'),
  ('999-hr-3', 'zzju00', 'Discharged from', '2031-03-01'),
  ('999-hr-4', 'zzju00', 'Referred to', '2031-01-12'),
  ('999-hr-4', 'zzju00', 'Hearings by (full committee)', '2031-01-20'),
  ('999-hr-5', 'zzju00', 'Referred to', '2031-01-12'),
  ('999-hr-5', 'zzju00', 'Unknown', '2031-01-13'),
  ('999-hres-6', 'zzju00', 'Referred to', '2031-01-14'),
  ('998-hr-7', 'zzju00', 'Referred to', '2029-01-14'),       -- another Congress
  ('999-s-8', 'zsfi00', 'Reported original measure', '2031-04-01'),
  ('999-hr-1', 'zzzz00', 'Referred to', '2031-01-10');       -- a code with no committee row still loads

do $$
declare
  got text;
begin
  select string_agg(format('%s/%s: bills %s referred %s hearings %s markup %s reported %s discharged %s other %s funnel %s/%s/%s latest %s',
    congress, committee_code, bills, referred, hearings, markup, reported, discharged, other_activity,
    referred_reported, referred_passed_chamber, referred_became_law, latest_activity), '; ' order by congress, committee_code)
  into got from committee_bill_counts where committee_code like 'z%';
  if got is distinct from
    '998/zzju00: bills 1 referred 1 hearings 0 markup 0 reported 0 discharged 0 other 0 funnel 1/1/1 latest 2029-01-14; '
    '999/zsfi00: bills 1 referred 0 hearings 0 markup 0 reported 1 discharged 0 other 0 funnel 0/0/0 latest 2031-04-01; '
    '999/zzju00: bills 6 referred 6 hearings 1 markup 1 reported 1 discharged 1 other 1 funnel 4/3/1 latest 2031-03-10; '
    '999/zzju01: bills 1 referred 0 hearings 1 markup 0 reported 0 discharged 0 other 0 funnel 0/0/0 latest 2031-02-01; '
    '999/zzzz00: bills 1 referred 1 hearings 0 markup 0 reported 0 discharged 0 other 0 funnel 0/0/0 latest 2031-01-10' then
    raise exception 'committee_bill_counts: %', got;
  end if;
end $$;

-- Visitors read through row-level security.
set local role anon;
do $$
begin
  if (select count(*) from committee_members where congress = 999) <> 3 then raise exception 'anon should read the stints'; end if;
  if (select count(*) from committee_congresses where congress = 999) <> 3 then raise exception 'anon should read the names'; end if;
  if (select count(*) from committee_snapshots where congress = 999) <> 1 then raise exception 'anon should read the snapshots'; end if;
  if (select bills from committee_bill_counts where congress = 999 and committee_code = 'zzju00') <> 6 then raise exception 'anon should read the counts'; end if;
end $$;
reset role;

-- Applying the migration again keeps every row, the shape and the privileges.
\ir ../migrations/20261210000000_committees.sql
do $$
begin
  if (select count(*) from committee_members where congress = 999) <> 3 then raise exception 're-running the migration lost stints'; end if;
  if (select count(*) from committee_congresses where congress = 999) <> 3 then raise exception 're-running the migration lost names'; end if;
  if (select count(*) from committee_snapshots) <> 1 then raise exception 're-running the migration lost snapshots'; end if;
  if (select parent_code from committees where code = 'zzju01') is distinct from 'zzju00' then raise exception 're-running the migration changed committees'; end if;
  if has_table_privilege('anon', 'committee_members', 'insert') then raise exception 'anon can insert stints after a re-run'; end if;
  if not has_table_privilege('anon', 'committee_bill_counts', 'select') then raise exception 'anon cannot read the counts after a re-run'; end if;
end $$;

\echo 'committees: ok'
rollback;

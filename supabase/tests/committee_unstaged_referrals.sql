-- Asserts committee_unstaged_referrals after migrations (run by CI's migrations job): visitors can
-- read it and nothing more, it runs as the visitor, it counts referred bills with no stage once each
-- per Congress and code, and applying its migration again keeps the privileges.
-- Each check raises an exception on failure; everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

do $$
declare
  r text;
  p text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if not has_table_privilege(r, 'committee_unstaged_referrals', 'select') then raise exception '% cannot read the view', r; end if;
    foreach p in array array['insert', 'update', 'delete', 'truncate', 'references', 'trigger'] loop
      if has_table_privilege(r, 'committee_unstaged_referrals', p) then raise exception '% has % on the view', r, p; end if;
    end loop;
  end loop;
  if not exists (select 1 from pg_class where relname = 'committee_unstaged_referrals' and 'security_invoker=true' = any(reloptions)) then
    raise exception 'committee_unstaged_referrals should be security_invoker';
  end if;
end $$;

insert into bills (id, congress, bill_type, number, status_stage) values
  ('999-hr-1', 999, 'hr', 1, null),
  ('999-hr-2', 999, 'hr', 2, null),
  ('999-hr-3', 999, 'hr', 3, 'became_law'),
  ('999-hr-4', 999, 'hr', 4, null),
  ('998-hr-5', 998, 'hr', 5, null);
insert into bill_committees (bill_id, committee_code, activity, activity_date) values
  ('999-hr-1', 'zzju00', 'Referred to', '2031-01-10'),
  ('999-hr-1', 'zzju00', 'Referred to', '2031-01-11'),       -- referred twice, one bill
  ('999-hr-1', 'zzju00', 'Markup by', '2031-02-10'),
  ('999-hr-2', 'zzju00', 'Referred to', '2031-01-10'),
  ('999-hr-2', 'zzju01', 'Referred to', '2031-01-12'),
  ('999-hr-3', 'zzju00', 'Referred to', '2031-01-10'),       -- has a stage: not counted
  ('999-hr-4', 'zzju00', 'Hearings by (full committee)', '2031-01-20'), -- not referred: not counted
  ('998-hr-5', 'zzju00', 'Referred to', '2029-01-14');       -- another Congress

do $$
declare
  got text;
begin
  select string_agg(format('%s/%s: %s', congress, committee_code, referred_no_stage), '; ' order by congress, committee_code)
  into got from committee_unstaged_referrals where committee_code like 'z%';
  if got is distinct from '998/zzju00: 1; 999/zzju00: 2; 999/zzju01: 1' then
    raise exception 'committee_unstaged_referrals: %', got;
  end if;
  -- The funnel leaves these bills out, so the page must too: 1 of the 3 referred to zzju00 in 999 has a stage.
  if (select referred - referred_became_law from committee_bill_counts where congress = 999 and committee_code = 'zzju00') <> 2 then
    raise exception 'committee_bill_counts and committee_unstaged_referrals disagree';
  end if;
end $$;

set local role anon;
do $$
begin
  if (select referred_no_stage from committee_unstaged_referrals where congress = 999 and committee_code = 'zzju00') <> 2 then
    raise exception 'anon should read the view';
  end if;
end $$;
reset role;

\ir ../migrations/20261211000000_committee_unstaged_referrals.sql
do $$
begin
  if not has_table_privilege('anon', 'committee_unstaged_referrals', 'select') then raise exception 'anon cannot read the view after a re-run'; end if;
  if has_table_privilege('anon', 'committee_unstaged_referrals', 'insert') then raise exception 'anon can insert after a re-run'; end if;
end $$;

\echo 'committee_unstaged_referrals: ok'
rollback;

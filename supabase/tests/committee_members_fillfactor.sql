-- Asserts committee_members' fillfactor after migrations (run by CI's migrations job), and that
-- applying its migration again leaves it as it is. Everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

do $$
begin
  if not exists (select 1 from pg_class where oid = 'public.committee_members'::regclass and 'fillfactor=70' = any(reloptions)) then
    raise exception 'committee_members should have fillfactor 70';
  end if;
end $$;

\ir ../migrations/20261212000000_committee_members_fillfactor.sql

do $$
begin
  if (select reloptions from pg_class where oid = 'public.committee_members'::regclass) is distinct from array['fillfactor=70'] then
    raise exception 'committee_members reloptions after a re-run: %', (select reloptions from pg_class where oid = 'public.committee_members'::regclass);
  end if;
end $$;

\echo 'committee_members_fillfactor: ok'
rollback;

-- Phase 1: party tallies for the vote pages, and a locked-down corrections form.

-- ---------------------------------------------------------------------------
-- Party tallies per roll call, grouped the way the site shows parties:
-- by caucus_at_vote, so an independent counts with the party they caucus with
-- (or as their own "I" group when congress-legislators records no caucus).
-- security_invoker keeps member_votes' row-level security: anon sees published votes only.
-- ---------------------------------------------------------------------------

create or replace view vote_party_tallies with (security_invoker = true) as
select
  vote_id,
  caucus_at_vote as caucus,
  count(*) filter (where position = 'yea')::int        as yea,
  count(*) filter (where position = 'nay')::int        as nay,
  count(*) filter (where position = 'present')::int    as present,
  count(*) filter (where position = 'not_voting')::int as not_voting,
  count(*) filter (where party_at_vote <> caucus_at_vote)::int as independents
from member_votes
group by vote_id, caucus_at_vote;

grant select on vote_party_tallies to anon, authenticated;

create index if not exists votes_chamber_voted_at_idx on votes (chamber, voted_at desc);

-- ---------------------------------------------------------------------------
-- Corrections form. Visitors no longer write to the table: the site's /api/report route
-- checks a Cloudflare Turnstile token and inserts with a server-only key.
-- The coordinator applied the revoke and policy drop to the live database by hand on
-- Dec 1, 2026; this repeats it so a fresh database ends up the same. Safe to re-run.
-- ---------------------------------------------------------------------------

revoke insert on data_reports from anon, authenticated;
drop policy if exists "public insert" on data_reports;

-- Keyed hash of the sender's IP (HMAC computed by the site), for per-visitor rate limits.
-- Never the IP itself; cleared after a day by the trigger below.
alter table data_reports add column if not exists client_hash text
  check (client_hash is null or char_length(client_hash) <= 64);

create index if not exists data_reports_created_idx on data_reports (created_at desc);
create index if not exists data_reports_client_idx on data_reports (client_hash, created_at desc)
  where client_hash is not null;
create index if not exists data_reports_new_idx on data_reports (id) where status = 'new';

-- Caps that hold whatever key is used to insert, so a leaked key or a bug in the site
-- can't fill the free 500 MB: 5 reports per visitor per hour, 200 per hour overall,
-- 1,000 unread (status 'new') in total.
create or replace function data_reports_guard() returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  -- One insert at a time, so concurrent requests can't all slip under a cap.
  perform pg_advisory_xact_lock(hashtext('data_reports_guard'));

  new.status := 'new';
  new.created_at := now();

  if new.client_hash is not null then
    select count(*) into n from data_reports
      where client_hash = new.client_hash and created_at > now() - interval '1 hour';
    if n >= 5 then
      raise exception 'data_reports: visitor limit reached' using errcode = 'P0001', hint = 'visitor_limit';
    end if;
  end if;

  select count(*) into n from data_reports where created_at > now() - interval '1 hour';
  if n >= 200 then
    raise exception 'data_reports: hourly limit reached' using errcode = 'P0001', hint = 'hourly_limit';
  end if;

  select count(*) into n from data_reports where status = 'new';
  if n >= 1000 then
    raise exception 'data_reports: unread limit reached' using errcode = 'P0001', hint = 'unread_limit';
  end if;

  -- Forget visitor hashes once they no longer count toward a limit.
  update data_reports set client_hash = null
    where client_hash is not null and created_at < now() - interval '1 day';

  return new;
end;
$$;

revoke all on function data_reports_guard() from public;

drop trigger if exists data_reports_guard on data_reports;
create trigger data_reports_guard
  before insert on data_reports
  for each row execute function data_reports_guard();

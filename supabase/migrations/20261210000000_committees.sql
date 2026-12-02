-- Phase 4, PR 12: committees and their members. Safe to re-run.
--
-- Committee names and membership are kept per Congress, so the 120th Congress needs no schema
-- change, and a committee renamed in a new Congress keeps its old name on the old Congress's bills.
--
--   committees            one row per committee or subcommittee code (Congress.gov's systemCode,
--                         e.g. hsju00, hsag03): the current record. Stays the foreign-key target.
--   committee_congresses  per Congress and code: the name, type and parent in that Congress, and
--                         where the name came from (Congress.gov first, congress-legislators when
--                         Congress.gov's list for that Congress lacks the code)
--   committee_members     per Congress, committee and member, one row per stint: the first and last
--                         day the nightly sync saw them on the roster (packages/sync/src/committees)
--   committee_snapshots   one row per Congress and day the sync wrote a roster: how many committees
--                         and members it held, and a hash of the membership file
--   committee_bill_counts a plain view: per Congress and code, bills by committee activity, and how
--                         far the referred bills got
--
-- Membership comes from congress-legislators' committee-membership-current.json, a snapshot of
-- today's rosters with no dates. A stint's first_seen and last_seen are the days the sync saw it,
-- not the days the House or Senate made the change. A stint is still running when its last_seen is
-- the Congress's latest committee_snapshots.read_on; nothing is known from before a Congress's
-- first snapshot. bill_committees keeps no foreign key to committees, so a code with no committee
-- row (a committee that no longer exists) still loads; supabase/checks/committees.sql lists them.

-- ---------------------------------------------------------------------------
-- committees: the current record of each code
-- ---------------------------------------------------------------------------

alter table committees
  add column if not exists type         text,                          -- Congress.gov's committeeTypeCode (Standing, Select, Subcommittee...)
  add column if not exists is_current   boolean not null default true, -- listed by the sources for the current Congress
  add column if not exists jurisdiction text;                          -- from congress-legislators, where it has it

alter table committees drop constraint if exists committees_code_format;
alter table committees add constraint committees_code_format check (code ~ '^[a-z]{4}[0-9]{2}$');

-- ---------------------------------------------------------------------------
-- committee_congresses: names per Congress
-- ---------------------------------------------------------------------------

create table if not exists committee_congresses (
  congress    smallint not null check (congress > 0),
  code        text not null references committees (code) on delete cascade,
  chamber     text not null check (chamber in ('house', 'senate', 'joint')),
  name        text not null,
  type        text,
  parent_code text,                     -- a subcommittee's committee, in the same Congress
  name_source text not null check (name_source in ('congress_gov', 'congress_legislators')),
  updated_at  timestamptz not null default now(),
  primary key (congress, code),
  -- Deferred, so a Congress's rows can be written in any order within the sync's transaction.
  constraint committee_congresses_parent_fkey foreign key (congress, parent_code)
    references committee_congresses (congress, code) deferrable initially deferred,
  check (parent_code is null or parent_code <> code)
);

-- ---------------------------------------------------------------------------
-- committee_members, rebuilt: one row per stint, per Congress. Phase 0's table (one row per
-- committee and member, with an as_of date) was never loaded; it's only replaced while it's empty.
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'committee_members' and column_name = 'as_of') then
    if exists (select 1 from committee_members) then
      raise exception 'committee_members still has Phase 0 rows; move them before applying this migration';
    end if;
    drop table committee_members;
  end if;
end $$;

create table if not exists committee_members (
  congress       smallint not null,
  committee_code text not null,
  bioguide_id    text not null references members (bioguide_id) on delete cascade,
  side           text check (side in ('majority', 'minority')), -- the roster's side, not the member's party
  rank           smallint check (rank > 0),                     -- within the side, as the roster gives it; null when it gives none
  -- The roster's title, normalized and last seen: Chairman, Chairwoman and Chair are chair; Vice
  -- Chairman and Vice Chair vice_chair; Cochairman co_chair; Ranking Member ranking_member; Ex
  -- Officio ex_officio (packages/sync/src/committees/parse.ts). Null for most members, and for a
  -- title the sync doesn't know (the run summary notes it).
  title          text check (title in ('chair', 'vice_chair', 'co_chair', 'ranking_member', 'ex_officio')),
  first_seen     date not null,                                 -- the first snapshot that listed them
  last_seen      date not null,                                 -- the latest snapshot that listed them
  primary key (congress, committee_code, bioguide_id, first_seen),
  foreign key (congress, committee_code) references committee_congresses (congress, code) on delete cascade,
  check (first_seen <= last_seen)
);

-- The primary key serves a committee's roster (congress, committee_code); this serves member pages.
create index if not exists committee_members_member_idx on committee_members (bioguide_id, congress);

-- ---------------------------------------------------------------------------
-- committee_snapshots: each roster the sync wrote
-- ---------------------------------------------------------------------------

create table if not exists committee_snapshots (
  congress    smallint not null check (congress > 0),
  read_on     date not null,                         -- the day (UTC) of the nightly run that read it
  read_at     timestamptz not null default now(),
  committees  integer not null check (committees >= 0),  -- committees and subcommittees with a roster
  members     integer not null check (members >= 0),     -- distinct members on any roster
  assignments integer not null check (assignments >= 0), -- stints running after this snapshot
  file_hash   text not null,                         -- sha256 (hex) of committee-membership-current.json as read
  primary key (congress, read_on)
);

-- ---------------------------------------------------------------------------
-- bill_committees: the committee page's bill list, newest activity first
-- ---------------------------------------------------------------------------

create index if not exists bill_committees_code_date_idx on bill_committees (committee_code, activity_date desc);

-- ---------------------------------------------------------------------------
-- committee_bill_counts: per Congress and committee code, distinct bills by activity. A full
-- committee's counts are for its own code only; its subcommittees' activity is under their codes,
-- so a bill isn't counted twice. The funnel counts the bills referred to the code by where they are
-- now (bills.status_stage): reported means at Reported by committee or any later stage, passed a
-- chamber means passed one or both, presented, vetoed, overridden, agreed to, sent to the states or
-- law. A bill that failed passage counts in neither.
-- ---------------------------------------------------------------------------

create or replace view committee_bill_counts with (security_invoker = true) as
select
  b.congress,
  bc.committee_code,
  count(distinct bc.bill_id)::int                                                                     as bills,
  count(distinct bc.bill_id) filter (where bc.activity = 'Referred to')::int                          as referred,
  count(distinct bc.bill_id) filter (where bc.activity like 'Hearings by%')::int                      as hearings,
  count(distinct bc.bill_id) filter (where bc.activity = 'Markup by')::int                            as markup,
  count(distinct bc.bill_id) filter (where bc.activity in ('Reported by', 'Reported original measure'))::int as reported,
  count(distinct bc.bill_id) filter (where bc.activity = 'Discharged from')::int                      as discharged,
  count(distinct bc.bill_id) filter (where bc.activity not in ('Referred to', 'Markup by', 'Reported by',
    'Reported original measure', 'Discharged from') and bc.activity not like 'Hearings by%')::int   as other_activity,
  count(distinct bc.bill_id) filter (where bc.activity = 'Referred to' and b.status_stage in (
    'reported', 'passed_one_chamber', 'passed_both', 'presented', 'became_law', 'vetoed',
    'veto_overridden', 'agreed_to', 'sent_to_states'))::int                                       as referred_reported,
  count(distinct bc.bill_id) filter (where bc.activity = 'Referred to' and b.status_stage in (
    'passed_one_chamber', 'passed_both', 'presented', 'became_law', 'vetoed',
    'veto_overridden', 'agreed_to', 'sent_to_states'))::int                                       as referred_passed_chamber,
  count(distinct bc.bill_id) filter (where bc.activity = 'Referred to'
    and b.status_stage in ('became_law', 'veto_overridden'))::int                                 as referred_became_law,
  max(bc.activity_date)                                                                               as latest_activity
from bill_committees bc
join bills b on b.id = bc.bill_id
group by b.congress, bc.committee_code;

-- ---------------------------------------------------------------------------
-- Access: visitors read all of it and nothing else (Supabase grants new objects to anon by
-- default). The sync connects as the owner, which bypasses row-level security.
-- ---------------------------------------------------------------------------

alter table committees           enable row level security;
alter table committee_congresses enable row level security;
alter table committee_members    enable row level security;
alter table committee_snapshots  enable row level security;

revoke all on committees, committee_congresses, committee_members, committee_snapshots, committee_bill_counts
  from public, anon, authenticated;
grant select on committees, committee_congresses, committee_members, committee_snapshots, committee_bill_counts
  to anon, authenticated;

drop policy if exists "public read" on committees;
create policy "public read" on committees for select to anon, authenticated using (true);
drop policy if exists "public read" on committee_congresses;
create policy "public read" on committee_congresses for select to anon, authenticated using (true);
drop policy if exists "public read" on committee_members;
create policy "public read" on committee_members for select to anon, authenticated using (true);
drop policy if exists "public read" on committee_snapshots;
create policy "public read" on committee_snapshots for select to anon, authenticated using (true);

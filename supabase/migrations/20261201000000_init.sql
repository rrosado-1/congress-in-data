-- congress-in-data: initial schema (Phase 0).
-- Natural keys everywhere so every sync write is an upsert.
-- Readable string IDs (bills: 119-hr-1234, votes: s-119-1-123) keep URLs and joins simple.

-- ---------------------------------------------------------------------------
-- Types
-- ---------------------------------------------------------------------------

create type chamber as enum ('house', 'senate');

-- Normalized roll call positions. Aye/Yea -> yea, No/Nay -> nay.
-- Impeachment trial Guilty / Not Guilty map to yea / nay; the original text is kept in raw_position.
-- "Present, Giving Live Pair" maps to present.
create type vote_position as enum ('yea', 'nay', 'present', 'not_voting');

create type publish_status as enum ('published', 'quarantined');

create type sync_status as enum ('running', 'succeeded', 'partial', 'failed');

-- ---------------------------------------------------------------------------
-- Members (merge of Congress.gov /member and unitedstates/congress-legislators)
-- ---------------------------------------------------------------------------

create table members (
  bioguide_id   text primary key,
  lis_id        text unique,              -- Senate roll call ID (congress-legislators id.lis)
  govtrack_id   integer unique,
  icpsr_id      integer,
  first_name    text not null,
  last_name     text not null,
  full_name     text not null,
  depiction_url text,
  updated_at    timestamptz not null default now()
);

create table terms (
  bioguide_id  text not null references members (bioguide_id) on delete cascade,
  chamber      chamber not null,
  start_date   date not null,
  end_date     date,
  state        char(2) not null,
  district     smallint,                  -- House only; 0 = at-large
  senate_class smallint check (senate_class in (1, 2, 3)),
  party        text not null,
  caucus       text,                      -- party an independent caucuses with
  primary key (bioguide_id, chamber, start_date)
);

-- Dated party periods from congress-legislators party_affiliations (mid-term switches).
create table party_periods (
  bioguide_id text not null references members (bioguide_id) on delete cascade,
  start_date  date not null,
  end_date    date,
  party       text not null,
  caucus      text,
  primary key (bioguide_id, start_date)
);

-- ---------------------------------------------------------------------------
-- Committees (Congress.gov /committee; current membership from congress-legislators)
-- ---------------------------------------------------------------------------

create table committees (
  code        text primary key,             -- e.g. hsif00
  chamber     text not null check (chamber in ('house', 'senate', 'joint')),
  name        text not null,
  parent_code text references committees (code),
  url         text,
  updated_at  timestamptz not null default now()
);

create table committee_members (
  committee_code text not null references committees (code) on delete cascade,
  bioguide_id    text not null references members (bioguide_id) on delete cascade,
  side           text check (side in ('majority', 'minority')),
  rank           smallint,
  title          text,
  as_of          date not null,
  primary key (committee_code, bioguide_id)
);

-- ---------------------------------------------------------------------------
-- Bills and resolutions (Congress.gov /bill and sub-resources)
-- ---------------------------------------------------------------------------

create table bills (
  id                 text primary key,      -- 119-hr-1234
  congress           smallint not null,
  bill_type          text not null,         -- hr, s, hjres, sjres, hconres, sconres, hres, sres
  number             integer not null,
  title              text,
  introduced_date    date,
  policy_area        text,
  sponsor_id         text references members (bioguide_id),
  latest_action_date date,
  latest_action_text text,
  status             text,                  -- derived from actions (see plan: Bill status)
  api_update_date    timestamptz,           -- Congress.gov updateDate, drives incremental sync
  updated_at         timestamptz not null default now(),
  unique (congress, bill_type, number)
);

create table bill_actions (
  id          bigint generated always as identity primary key,
  bill_id     text not null references bills (id) on delete cascade,
  action_date date not null,
  action_time time,
  chamber     chamber,
  action_code text,
  type        text,
  text        text not null,
  text_hash   text not null,
  unique nulls not distinct (bill_id, action_date, action_code, text_hash)
);

create table bill_cosponsors (
  bill_id          text not null references bills (id) on delete cascade,
  bioguide_id      text not null references members (bioguide_id),
  sponsorship_date date,
  is_original      boolean not null default false,
  withdrawn_date   date,
  primary key (bill_id, bioguide_id)
);

create table bill_subjects (
  bill_id text not null references bills (id) on delete cascade,
  subject text not null,
  primary key (bill_id, subject)
);

create table bill_committees (
  bill_id        text not null references bills (id) on delete cascade,
  committee_code text not null,             -- no FK: historic committees may be absent from committees
  activity       text not null,
  activity_date  date not null,
  primary key (bill_id, committee_code, activity, activity_date)
);

-- ---------------------------------------------------------------------------
-- Roll call votes (House: Clerk XML, Senate: senate.gov XML)
-- ---------------------------------------------------------------------------

create table votes (
  id                 text primary key,      -- h-119-1-45, s-119-1-123
  chamber            chamber not null,
  congress           smallint not null,
  session            smallint not null,
  roll_number        integer not null,
  voted_at           timestamptz not null,
  question           text,
  title              text,
  result             text,
  majority_required  text,
  bill_id            text,                  -- no FK: votes can sync before their bill does
  amendment_ref      text,
  nomination_ref     text,                  -- e.g. PN123; non-null means a nomination vote
  tie_breaker        jsonb,                 -- Senate VP tie-breaker {by_whom, vote}
  official_totals    jsonb,                 -- totals as published, used to validate member_votes
  status             publish_status not null default 'published',
  quarantine_reason  text,
  source_url         text not null,
  source_modified_at timestamptz,
  updated_at         timestamptz not null default now(),
  unique (chamber, congress, session, roll_number)
);

create table member_votes (
  vote_id        text not null references votes (id) on delete cascade,
  bioguide_id    text not null references members (bioguide_id),
  position       vote_position not null,
  raw_position   text not null,             -- as published, e.g. "Present, Giving Live Pair"
  party_at_vote  text not null,
  caucus_at_vote text not null,             -- independents grouped with the party they caucus with
  state_at_vote  char(2) not null,
  primary key (vote_id, bioguide_id)
);

-- ---------------------------------------------------------------------------
-- Sync bookkeeping and visitor corrections
-- ---------------------------------------------------------------------------

-- Recent source payloads only; archive older ones outside Postgres to stay under 500 MB.
create table raw_payloads (
  source     text not null,                 -- congress-gov, house-clerk, senate, congress-legislators
  key        text not null,                 -- path or URL within the source
  fetched_at timestamptz not null default now(),
  hash       text not null,                 -- sha256 of body; unchanged hash skips the write
  body       text not null,
  primary key (source, key)
);

create table sync_runs (
  id            bigint generated always as identity primary key,
  job           text not null,              -- incremental, nightly, backfill
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  status        sync_status not null default 'running',
  requests_used integer not null default 0, -- Congress.gov API requests (key quota)
  cursor        jsonb,                      -- resumable backfill position
  error         text
);

create table data_reports (
  id         bigint generated always as identity primary key,
  page_path  text not null check (char_length(page_path) <= 300),
  entity_ref text check (char_length(entity_ref) <= 100),
  message    text not null check (char_length(message) between 1 and 4000),
  contact    text check (char_length(contact) <= 200),
  status     text not null default 'new' check (status in ('new', 'triaged', 'fixed', 'upstream', 'rejected')),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Indexes for the site's main reads
-- ---------------------------------------------------------------------------

create index terms_bioguide_idx on terms (bioguide_id);
create index bills_latest_action_idx on bills (latest_action_date desc);
create index bills_sponsor_idx on bills (sponsor_id);
create index bill_actions_bill_idx on bill_actions (bill_id, action_date desc);
create index bill_cosponsors_member_idx on bill_cosponsors (bioguide_id);
create index votes_voted_at_idx on votes (voted_at desc);
create index votes_bill_idx on votes (bill_id) where bill_id is not null;
create index member_votes_member_idx on member_votes (bioguide_id);
create index committee_members_member_idx on committee_members (bioguide_id);
create index sync_runs_job_idx on sync_runs (job, started_at desc);

-- ---------------------------------------------------------------------------
-- Access: the site reads with the anon key and RLS allows select only.
-- The sync job connects directly as the database owner, which bypasses RLS.
-- ---------------------------------------------------------------------------

revoke all on all tables in schema public from anon, authenticated;

alter table members           enable row level security;
alter table terms             enable row level security;
alter table party_periods     enable row level security;
alter table committees        enable row level security;
alter table committee_members enable row level security;
alter table bills             enable row level security;
alter table bill_actions      enable row level security;
alter table bill_cosponsors   enable row level security;
alter table bill_subjects     enable row level security;
alter table bill_committees   enable row level security;
alter table votes             enable row level security;
alter table member_votes      enable row level security;
alter table raw_payloads      enable row level security;
alter table sync_runs         enable row level security;
alter table data_reports      enable row level security;

grant select on
  members, terms, party_periods, committees, committee_members,
  bills, bill_actions, bill_cosponsors, bill_subjects, bill_committees,
  votes, member_votes
to anon, authenticated;

create policy "public read" on members           for select to anon, authenticated using (true);
create policy "public read" on terms             for select to anon, authenticated using (true);
create policy "public read" on party_periods     for select to anon, authenticated using (true);
create policy "public read" on committees        for select to anon, authenticated using (true);
create policy "public read" on committee_members for select to anon, authenticated using (true);
create policy "public read" on bills             for select to anon, authenticated using (true);
create policy "public read" on bill_actions      for select to anon, authenticated using (true);
create policy "public read" on bill_cosponsors   for select to anon, authenticated using (true);
create policy "public read" on bill_subjects     for select to anon, authenticated using (true);
create policy "public read" on bill_committees   for select to anon, authenticated using (true);

-- Quarantined votes (failed validation) stay hidden until fixed.
create policy "public read published" on votes
  for select to anon, authenticated using (status = 'published');
create policy "public read published" on member_votes
  for select to anon, authenticated
  using (exists (select 1 from votes v where v.id = vote_id and v.status = 'published'));

-- Freshness stamps: the site may read when jobs ran, never their errors or cursors.
grant select (id, job, started_at, finished_at, status) on sync_runs to anon, authenticated;
create policy "public read" on sync_runs for select to anon, authenticated using (true);

-- Corrections form: insert-only for visitors; they can't read anyone's reports.
grant insert (page_path, entity_ref, message, contact) on data_reports to anon, authenticated;
create policy "public insert" on data_reports
  for insert to anon, authenticated with check (status = 'new');

-- raw_payloads: no public access at all.

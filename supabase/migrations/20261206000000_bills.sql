-- Phase 2, PR 5: bills and resolutions from Congress.gov (the item, its actions, cosponsors and
-- committee activity), and the link from roll calls to the bills whose actions cite them.
-- Safe to re-run.
--
-- Congress.gov's JSON isn't kept (raw_payloads stays for the House and Senate XML): updateDate
-- tells the sync whether a bill changed, and every field the site shows is in a column.

-- ---------------------------------------------------------------------------
-- Sponsors and cosponsors who aren't in members yet (congress-legislators hasn't listed them, or
-- they left before the current file) get a stub row built from Congress.gov's name fields, so a
-- bill never has a broken foreign key. The next congress-legislators load fills the real row and
-- clears the flag (packages/sync/src/members.ts). Stubs are written with updated_at at the epoch,
-- so they don't count as a member refresh for the quarantine retries (jobs/votes.ts).
-- ---------------------------------------------------------------------------

alter table members add column if not exists is_stub boolean not null default false;

-- ---------------------------------------------------------------------------
-- bills: status columns (filled by the derived-status step, PR 6), laws, counts, origin chamber,
-- and when the sync last read the bill in full.
-- ---------------------------------------------------------------------------

do $$
begin
  -- Phase 0's free-form "status" becomes the finer status code next to the stage.
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'bills' and column_name = 'status') then
    alter table bills rename column status to status_detail;
  end if;
end $$;

alter table bills
  add column if not exists status_stage    text,                       -- see BILL_STAGES (PR 6)
  add column if not exists status_date     date,                       -- date of the action that set the stage
  add column if not exists laws            text[] not null default '{}', -- e.g. {"Public Law 119-21"}
  add column if not exists cosponsor_count integer check (cosponsor_count >= 0), -- current, without withdrawn
  add column if not exists origin_chamber  chamber,
  add column if not exists fetched_at      timestamptz;                -- when the sync last read the item and its lists

alter table bills drop constraint if exists bills_status_stage_check;
alter table bills add constraint bills_status_stage_check check (status_stage is null or status_stage in (
  'introduced', 'referred', 'reported', 'passed_one_chamber', 'passed_both', 'presented',
  'became_law', 'vetoed', 'veto_overridden', 'failed', 'agreed_to', 'sent_to_states'
));

-- ---------------------------------------------------------------------------
-- bill_actions, rebuilt: oldest first by seq (a bill's actions are replaced as a whole whenever
-- the bill changes), the source system that recorded each one (0 Senate, 1 House committee,
-- 2 House floor, 9 Library of Congress; the same step is often recorded twice), a 16-byte digest of
-- the text in place of the 64-character hex, the roll calls each action cites, and the committees
-- it names (two committees can record the same words on the same day: they're two steps).
-- Phase 0's table was never loaded; it's only replaced while it's empty.
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'bill_actions' and column_name = 'id') then
    if exists (select 1 from bill_actions) then
      raise exception 'bill_actions still has Phase 0 rows; move them before applying this migration';
    end if;
    drop table bill_actions;
  end if;
end $$;

create table if not exists bill_actions (
  bill_id       text not null references bills (id) on delete cascade,
  seq           smallint not null check (seq >= 0),   -- 0 = the bill's first action
  action_date   date not null,
  action_time   time,                                 -- some House actions only
  source_system smallint check (source_system >= 0),  -- Congress.gov sourceSystem.code
  action_code   text,
  type          text,                                 -- Congress.gov's category: Floor, IntroReferral, BecameLaw ...
  text          text not null,
  text_hash     bytea generated always as (decode(md5(text), 'hex')) stored,
  vote_ids      text[],                               -- recordedVotes as vote IDs (h-119-1-123); null when none
  committee_codes text[],                             -- the action's committees (systemCodes, sorted); null when none
  primary key (bill_id, seq),
  unique nulls not distinct (bill_id, action_date, action_time, action_code, source_system, text_hash, committee_codes)
);

-- "Which bills cite this roll call", for vote pages and the link below. Only the few actions with a
-- recorded vote are indexed.
create index if not exists bill_actions_votes_idx on bill_actions using gin (vote_ids) where vote_ids is not null;

alter table bill_actions enable row level security;
revoke all on bill_actions from anon, authenticated;
grant select on bill_actions to anon, authenticated;
drop policy if exists "public read" on bill_actions;
create policy "public read" on bill_actions for select to anon, authenticated using (true);

-- ---------------------------------------------------------------------------
-- Votes to bills. votes.bill_id comes from the vote file (the Clerk's legis-num, senate.gov's
-- document); bill_id_from_actions from the bills whose actions cite the roll call. linked_bill_id
-- is the one the site uses (the file's, else the actions'), and bill_link says how the two compare,
-- so a disagreement is visible and countable:
--   agree, file_only, actions_only, disagree (the file's bill wins), or null when neither names one.
-- ---------------------------------------------------------------------------

alter table votes add column if not exists bill_id_from_actions text;  -- no FK, like bill_id
alter table votes add column if not exists linked_bill_id text
  generated always as (coalesce(bill_id, bill_id_from_actions)) stored;
alter table votes add column if not exists bill_link text
  generated always as (
    case
      when bill_id is null and bill_id_from_actions is null then null
      when bill_id_from_actions is null then 'file_only'
      when bill_id is null then 'actions_only'
      when bill_id = bill_id_from_actions then 'agree'
      else 'disagree'
    end
  ) stored;

create index if not exists votes_linked_bill_idx on votes (linked_bill_id) where linked_bill_id is not null;

-- Recomputes votes.bill_id_from_actions from every action's recorded votes, and returns the votes
-- whose value changed (with the old value, so both bills' pages can be refreshed). When several
-- bills cite one roll call, the vote file's own bill is kept if it's among them (a rule vote cited
-- by both the rule and the bill it brings up), else the lowest bill ID, so the result is stable.
create or replace function reconcile_vote_bills()
returns table (vote_id text, bill_id text, previous_bill_id text)
language sql
set search_path = public, pg_temp
as $$
  with cited as (
    select distinct c.vote_id, a.bill_id
    from bill_actions a cross join lateral unnest(a.vote_ids) as c(vote_id)
    where a.vote_ids is not null
  ),
  picked as (
    select c.vote_id, coalesce(min(c.bill_id) filter (where c.bill_id = v.bill_id), min(c.bill_id)) as bill_id
    from cited c join votes v on v.id = c.vote_id
    group by c.vote_id
  ),
  target as (
    select v.id, p.bill_id as new_bill, v.bill_id_from_actions as old_bill
    from votes v left join picked p on p.vote_id = v.id
    where v.bill_id_from_actions is distinct from p.bill_id
  )
  update votes v set bill_id_from_actions = t.new_bill
  from target t
  where v.id = t.id
  returning v.id, t.new_bill, t.old_bill
$$;

revoke all on function reconcile_vote_bills() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The hourly resume check also resumes a bill backfill whose run was killed mid-way. The backfill
-- saves its cursor after every page, so a killed run's row says the bills were still in progress
-- (cursor stage 'bills'); before, a killed first run would have ended the chain, since the run
-- before it (the Phase 1 vote backfill) had succeeded. Everything else is as in 20261205000000:
-- three abandoned runs in a row still stop the chain.
-- ---------------------------------------------------------------------------

create or replace function backfill_pending(p_size_limit bigint)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  with runs as (
    select
      r.status,
      r.stop_reason,
      r.started_at,
      r.cursor,
      (r.status = 'running' and r.started_at < now() - interval '7 hours')
        or (r.status = 'failed' and coalesce(r.error, '') like 'abandoned:%') as abandoned
    from sync_runs r
    where r.job = 'backfill'
  ),
  latest as (
    select abandoned from runs order by started_at desc limit 3
  )
  select case
    when (select count(*) from latest where abandoned) >= 3 then false
    else coalesce((
      select r.status = 'partial' and (
        r.stop_reason in ('request_budget', 'hourly_quota', 'time_limit')
        or (r.stop_reason = 'size_limit' and pg_database_size(current_database()) < p_size_limit)
      )
      from runs r
      where not r.abandoned
      order by r.started_at desc
      limit 1
    ), false)
    or coalesce((
      select r.abandoned and coalesce(r.cursor ->> 'stage', '') = 'bills'
      from runs r
      order by r.started_at desc
      limit 1
    ), false)
  end
$$;

revoke all on function backfill_pending(bigint) from public, anon, authenticated;

-- Phase 2, PR 8: the activity feed on the home page. Safe to re-run.
--
-- activity_feed is a materialized view with one row per thing that happened:
--   vote              each published roll call (Speaker elections and nominations included, as on the
--                     vote pages; quarantined votes left out, as row-level security hides them there)
--   bill_stage        a bill reaching the stage it's at now (bills.status_stage on bills.status_date),
--                     for the stages that mean something happened: reported by committee and every
--                     stage after it. Introduced and Referred to committee don't make a row (the daily
--                     count covers new bills); cosponsor changes and procedural steps never set a stage.
--   bills_introduced  how many bills and resolutions were introduced in one chamber on one day
--
-- Only each bill's current stage is stored (bills.status_stage/status_date), not the history of its
-- stages, so a bill has one bill_stage row: when it moves on, the row moves to the new stage and day.
-- A bill that passed the House on Monday and the Senate on Thursday shows only "passed both chambers"
-- on Thursday. Rebuilding past stages would mean running the status machine (packages/sync/src/bills/
-- status.ts) over every prefix of every bill's actions; the roll call rows already show those votes.
--
-- Headlines are built here from stored fields: chamber, result, the measure's number, the stage and
-- bill_info's code, counts. No source wording goes into a headline; titles (and a vote's question,
-- for the line under it) are carried in their own columns.
--
-- Materialized views have no row-level security, so the view itself leaves out what visitors mustn't
-- see (votes that aren't published) and holds only columns that are public in their tables. Visitors
-- get select on it and nothing else; only the sync refreshes it, through refresh_activity_feed().
--
-- Size: about 2,000 roll calls, 2,500 bills past committee and 600 daily counts make a Congress of
-- about 5,000 rows, 1.8 MB with its indexes (supabase/tests/activity_feed.sql measures a synthetic one).

-- ---------------------------------------------------------------------------
-- Headline helpers. Pure functions of their arguments; search_path is set because Postgres 17 runs
-- a materialized view's refresh with a search_path of pg_catalog only.
-- ---------------------------------------------------------------------------

-- "H.R. 30" from "119-hr-30"; null for anything else.
create or replace function activity_feed_bill_label(p_bill_id text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case m[1]
      when 'hr' then 'H.R.' when 's' then 'S.'
      when 'hjres' then 'H.J.Res.' when 'sjres' then 'S.J.Res.'
      when 'hconres' then 'H.Con.Res.' when 'sconres' then 'S.Con.Res.'
      when 'hres' then 'H.Res.' when 'sres' then 'S.Res.'
    end || ' ' || ltrim(m[2], '0')
  from (select regexp_match(p_bill_id, '^\d{1,3}-([a-z]+)-(\d{1,5})$') as m) x
$$;

-- Whether a roll call's result (votes.result, as the chamber wrote it) says the question passed:
-- true, false, or null when it doesn't say ("Guilty", a candidate's name, "Well Taken"). The same
-- rules as votePassed() in packages/sync/src/bills/derive.ts, which the bill status uses.
create or replace function activity_feed_vote_passed(p_result text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when r = '' then null
    when r ~ '\yveto (not sustained|overridden)\y' then true
    when r ~ '\y(fail(ed)?|defeated|rejected|not agreed|not invoked|not passed|not adopted|not confirmed|veto sustained)\y' then false
    when r ~ '\y(passed|agreed to|adopted|confirmed|invoked|concurred)\y' then true
    else null
  end
  from (select lower(btrim(coalesce(p_result, ''))) as r) x
$$;

-- The stages that make a bill_stage row. Kept in step with FEED_STAGES in packages/sync/src/feed.ts.
create or replace function activity_feed_counts_stage(p_stage text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(p_stage in (
    'reported', 'passed_one_chamber', 'passed_both', 'presented', 'became_law', 'vetoed',
    'veto_overridden', 'failed', 'agreed_to', 'sent_to_states'
  ), false)
$$;

-- The chamber a stage happened in, for the chamber filter; null when it isn't one chamber's step
-- (passed both, sent to the President, signed, vetoed, sent to the states, a concurrent resolution
-- agreed to).
--   Reported, passed one chamber, failed: the chamber bill_info's code names (PASS_OVER:HOUSE,
--     FAIL:SECOND:SENATE; a failed suspension vote is the House's), else the source system that
--     recorded the action (1 House committee, 2 House floor, 0 Senate), else the committee's code
--     (hs..., ss...), else the chamber the bill started in. The code can stop naming the chamber
--     when a later step changes it without changing the stage (PROV_KILL:CLOTUREFAILED).
--   Passed both with changes (PASS_BACK:SENATE), a veto sustained in one chamber
--     (VETOED:OVERRIDE_FAIL_ORIGINATING:HOUSE): the chamber it names.
--   A simple resolution agreed to: its own chamber.
create or replace function activity_feed_stage_chamber(
  p_stage text, p_detail text, p_bill_type text, p_source_system smallint, p_committee_codes text[]
)
returns chamber
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_stage in ('reported', 'passed_one_chamber', 'failed') then case
      when p_detail ~ ':HOUSE$' or p_detail = 'PROV_KILL:SUSPENSIONFAILED' then 'house'::chamber
      when p_detail ~ ':SENATE$' then 'senate'::chamber
      when p_source_system in (1, 2) then 'house'::chamber
      when p_source_system = 0 then 'senate'::chamber
      when p_committee_codes[1] like 'h%' then 'house'::chamber
      when p_committee_codes[1] like 's%' then 'senate'::chamber
      when p_bill_type like 'h%' then 'house'::chamber
      when p_bill_type like 's%' then 'senate'::chamber
    end
    when p_stage = 'passed_both' and p_detail ~ '^PASS_BACK:' or p_stage = 'vetoed' and p_detail ~ '^VETOED:OVERRIDE_FAIL' then case
      when p_detail ~ ':HOUSE$' then 'house'::chamber
      when p_detail ~ ':SENATE$' then 'senate'::chamber
    end
    when p_stage = 'agreed_to' and p_bill_type = 'hres' then 'house'::chamber
    when p_stage = 'agreed_to' and p_bill_type = 'sres' then 'senate'::chamber
  end
$$;

-- "H.R. 812 passed the House", "S. 99 became law".
create or replace function activity_feed_stage_headline(p_bill_id text, p_stage text, p_detail text, p_chamber chamber)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case p_stage
    when 'reported' then label || ' reported by ' || coalesce(case p_chamber when 'house' then 'a House committee' when 'senate' then 'a Senate committee' end, 'committee')
    when 'passed_one_chamber' then label || ' passed ' || coalesce(house, 'one chamber')
    when 'passed_both' then case
      when p_detail like 'PASS_BACK:%' and house is not null then label || ' passed ' || house || ' with changes'
      else label || ' passed both chambers'
    end
    when 'presented' then label || ' sent to the President'
    when 'became_law' then case p_detail
      when 'ENACTED:VETO_OVERRIDE' then label || ' became law over the President''s veto'
      when 'ENACTED:TENDAYRULE' then label || ' became law without the President''s signature'
      else label || ' became law'
    end
    when 'vetoed' then case
      when p_detail = 'VETOED:POCKET' then label || ' pocket-vetoed by the President'
      when p_detail like 'VETOED:OVERRIDE_FAIL%' then 'Veto of ' || label || ' sustained' || coalesce(' in ' || house, '')
      else label || ' vetoed by the President'
    end
    when 'veto_overridden' then 'Veto of ' || label || ' overridden'
    when 'failed' then case
      when p_detail = 'PROV_KILL:SUSPENSIONFAILED' then label || ' failed in the House under suspension of the rules'
      else label || ' failed' || coalesce(' in ' || house, '')
    end
    when 'agreed_to' then label || ' agreed to ' || coalesce('in ' || house, 'by both chambers')
    when 'sent_to_states' then label || ' sent to the states for ratification'
  end
  from (select
    coalesce(activity_feed_bill_label(p_bill_id), p_bill_id) as label,
    case p_chamber when 'house' then 'the House' when 'senate' then 'the Senate' end as house
  ) x
$$;

-- "Senate rejects cloture on H.R. 4321, 47–51". The verb comes from the result (passed, failed, or
-- not said), the object from the kind of question and the measure's number; the question's own
-- words are never copied. p_has_winner is for Speaker elections: whether a candidate won a majority.
create or replace function activity_feed_vote_headline(
  p_chamber chamber, p_kind text, p_question text, p_result text, p_bill_id text, p_nomination boolean,
  p_yea int, p_nay int, p_roll int, p_has_winner boolean
)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  house   text := case p_chamber when 'senate' then 'Senate' else 'House' end;
  other   text := case p_chamber when 'senate' then 'House''s' else 'Senate''s' end;
  q       text := lower(coalesce(p_question, ''));
  passed  boolean := activity_feed_vote_passed(p_result);
  label   text := activity_feed_bill_label(p_bill_id);
  -- What the vote was about: the measure, else a nomination; null when the record names neither.
  subject text := coalesce(activity_feed_bill_label(p_bill_id), case when p_nomination then 'a nomination' end);
  -- A verb for agreeing, one for rejecting, one when the result doesn't say; then what follows it.
  yes     text;
  no      text;
  unsure  text := ' votes on ';
  obj     text;
  v_text  text;
begin
  if p_kind = 'election' then
    return house || case
      when p_has_winner then ' elects a Speaker'
      when p_has_winner is false then ' ballot for Speaker ends without a majority'
      else ' votes for Speaker'
    end;
  end if;

  if q ~ 'cloture' then
    yes := ' invokes '; no := ' rejects '; obj := 'cloture' || coalesce(' on ' || subject, '');
  elsif q ~ '(veto|objections of the president)' then
    yes := ' votes to override '; no := ' sustains '; obj := 'the veto' || coalesce(' of ' || subject, '');
  elsif q ~ 'conference report' then
    yes := ' agrees to '; no := ' rejects '; obj := 'the conference report' || coalesce(' on ' || subject, '');
  elsif q ~ '(concur|agree)\M.*\m(senate|house) amendment' then
    yes := ' agrees to '; no := ' rejects '; obj := 'the ' || other || ' changes' || coalesce(' to ' || subject, '');
  elsif q ~ '\mtable\M' then
    yes := ' agrees to '; no := ' rejects '; obj := 'a motion to table' || coalesce(' in debate on ' || subject, '');
  elsif q ~ '\mamendment' then
    yes := ' adopts '; no := ' rejects '; obj := 'an amendment' || coalesce(' to ' || subject, '');
  elsif p_nomination and q ~ 'nomination' then
    yes := ' confirms '; no := ' rejects '; obj := 'a nomination';
  elsif q ~ '(passage|suspend the rules and (pass|agree)|^on (the )?(joint |concurrent )?resolution$|agreeing to the (joint |concurrent )?resolution|^on the bill$)' then
    yes := case when split_part(p_bill_id, '-', 2) in ('hres', 'sres', 'hconres', 'sconres') then ' agrees to ' else ' passes ' end;
    no := ' rejects '; obj := coalesce(label, 'a measure');
  elsif q ~ 'recommit' then
    yes := ' agrees to '; no := ' rejects '; obj := 'a motion to recommit' || coalesce(' ' || subject, '');
  elsif q ~ 'proceed' then
    yes := ' agrees to '; no := ' rejects '; obj := 'a motion to proceed' || coalesce(' to ' || subject, '');
  elsif q ~ 'discharge' then
    yes := ' agrees to '; no := ' rejects '; obj := 'a motion to discharge' || coalesce(' ' || subject, '');
  elsif q ~ 'previous question' then
    yes := ' orders '; no := ' rejects '; obj := 'the previous question' || coalesce(' on ' || subject, '');
  elsif q ~ 'point of order' then
    yes := ' votes on '; no := ' votes on '; obj := 'a point of order' || coalesce(' on ' || subject, '');
  elsif q ~ 'quorum' then
    return house || ' quorum call';
  elsif q ~ 'motion' then
    yes := ' agrees to '; no := ' rejects '; obj := 'a motion' || coalesce(' on ' || subject, '');
  elsif subject is not null then
    yes := ' votes on '; no := ' votes on '; obj := subject;
  else
    return house || ' roll call ' || p_roll;
  end if;

  v_text := house || case passed when true then yes when false then no else unsure end || obj;
  if p_yea is not null and p_nay is not null then
    v_text := v_text || ', ' || p_yea || '–' || p_nay;
  end if;
  return v_text;
end;
$$;

-- "38 bills and resolutions introduced in the House".
create or replace function activity_feed_count_headline(p_chamber chamber, p_n int)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select p_n || case when p_n = 1 then ' bill or resolution' else ' bills and resolutions' end
    || ' introduced in the ' || case p_chamber when 'senate' then 'Senate' else 'House' end
$$;

-- ---------------------------------------------------------------------------
-- The view. Days are Eastern: a roll call's day is its Eastern date; Congress.gov's action and
-- introduced dates are already the day in Washington.
--   id          unique key, for concurrent refreshes: vote:{vote id}, stage:{bill id},
--               introduced:{congress}:{chamber}:{date}
--   occurred_at a vote's time; null for bill rows, which have a date only
--   chamber     null for a bill step that isn't one chamber's (the site shows those under both)
--   vote_id     the roll call; on a bill_stage row, the published roll call the stage's action cites
--   title       the vote's or bill's title as published, cut to 200 characters
--   question    a vote's question as published (On Passage, On the Cloture Motion), for the line under it
--   result      a vote's result as published (Passed, Cloture Motion Rejected), as the votes list shows it
--   yea, nay    a vote's official totals; bill_count the daily count
-- ---------------------------------------------------------------------------

create materialized view if not exists activity_feed as
select
  'vote:' || v.id as id,
  'vote'::text as kind,
  (v.voted_at at time zone 'America/New_York')::date as occurred_on,
  v.voted_at as occurred_at,
  v.congress,
  v.chamber,
  v.id as vote_id,
  v.linked_bill_id as bill_id,
  null::text as stage,
  activity_feed_vote_headline(
    v.chamber, v.kind, v.question, v.result, v.linked_bill_id, v.nomination_ref is not null,
    case when v.kind <> 'election' then (v.official_totals ->> 'yea')::int end,
    case when v.kind <> 'election' then (v.official_totals ->> 'nay')::int end,
    v.roll_number,
    case when v.kind = 'election' then (
      select max(c.total) * 2 > sum(c.total)
      from jsonb_to_recordset(case when jsonb_typeof(v.official_totals -> 'candidates') = 'array' then v.official_totals -> 'candidates' else '[]'::jsonb end)
        as c (candidate text, total int)
      where lower(c.candidate) not in ('present', 'not voting')
    ) end
  ) as headline,
  left(v.title, 200) as title,
  left(v.question, 200) as question,
  left(v.result, 80) as result,
  v.roll_number,
  case when v.kind <> 'election' then (v.official_totals ->> 'yea')::int end as yea,
  case when v.kind <> 'election' then (v.official_totals ->> 'nay')::int end as nay,
  v.nomination_ref is not null as nomination,
  v.kind = 'election' as election,
  null::int as bill_count
from votes v
where v.status = 'published'

union all

select
  'stage:' || b.id,
  'bill_stage',
  b.status_date,
  null::timestamptz,
  b.congress,
  s.chamber,
  cited.vote_id,
  b.id,
  b.status_stage,
  activity_feed_stage_headline(b.id, b.status_stage, b.status_detail, s.chamber),
  left(b.title, 200),
  null::text,
  null::text,
  null::int,
  null::int,
  null::int,
  false,
  false,
  null::int
from bills b
left join bill_actions a on a.bill_id = b.id and a.seq = b.status_seq
cross join lateral (
  select activity_feed_stage_chamber(b.status_stage, b.status_detail, b.bill_type, a.source_system, a.committee_codes) as chamber
) s
left join lateral (
  select cv.id as vote_id
  from unnest(a.vote_ids) as c (vote_id)
  join votes cv on cv.id = c.vote_id and cv.status = 'published'
  order by cv.voted_at desc
  limit 1
) cited on true
where activity_feed_counts_stage(b.status_stage) and b.status_date is not null

union all

select
  'introduced:' || d.congress || ':' || d.chamber || ':' || d.introduced_date,
  'bills_introduced',
  d.introduced_date,
  null::timestamptz,
  d.congress,
  d.chamber,
  null::text,
  null::text,
  null::text,
  activity_feed_count_headline(d.chamber, d.n),
  null::text,
  null::text,
  null::text,
  null::int,
  null::int,
  null::int,
  false,
  false,
  d.n
from (
  select congress, coalesce(origin_chamber, case when bill_type like 'h%' then 'house' else 'senate' end::chamber) as chamber,
    introduced_date, count(*)::int as n
  from bills
  where introduced_date is not null
  group by 1, 2, 3
) d
with data;

create unique index if not exists activity_feed_id_idx on activity_feed (id);
create index if not exists activity_feed_day_idx on activity_feed (occurred_on desc);

-- Visitors read it, and nothing else (Supabase grants new objects to anon by default).
revoke all on activity_feed from public, anon, authenticated;
grant select on activity_feed to anon, authenticated;

-- ---------------------------------------------------------------------------
-- The sync's refresh. Concurrent, so visitors keep reading the old rows while it runs; but a view
-- that has never been filled (created or reset WITH NO DATA) can't be refreshed concurrently, so
-- that first refresh is a plain one. Security definer, so the sync could call it as a role that
-- doesn't own the view; nobody else may.
-- ---------------------------------------------------------------------------

create or replace function refresh_activity_feed()
returns table (refreshed_concurrently boolean, feed_rows bigint)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_populated boolean;
begin
  select c.relispopulated into v_populated
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relname = 'activity_feed' and c.relkind = 'm';
  if v_populated is null then
    raise exception 'activity_feed does not exist; apply the activity feed migration';
  end if;
  if v_populated then
    refresh materialized view concurrently public.activity_feed;
  else
    refresh materialized view public.activity_feed;
  end if;
  return query select v_populated, (select count(*) from public.activity_feed);
end;
$$;

revoke all on function refresh_activity_feed() from public, anon, authenticated;
revoke all on function activity_feed_bill_label(text) from public, anon, authenticated;
revoke all on function activity_feed_vote_passed(text) from public, anon, authenticated;
revoke all on function activity_feed_counts_stage(text) from public, anon, authenticated;
revoke all on function activity_feed_stage_chamber(text, text, text, smallint, text[]) from public, anon, authenticated;
revoke all on function activity_feed_stage_headline(text, text, text, chamber) from public, anon, authenticated;
revoke all on function activity_feed_vote_headline(chamber, text, text, text, text, boolean, int, int, int, boolean) from public, anon, authenticated;
revoke all on function activity_feed_count_headline(chamber, int) from public, anon, authenticated;

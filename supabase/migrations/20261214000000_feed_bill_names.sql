-- The activity feed leads with a measure's name: "House passes Laken Riley Act, 220–211" in place of
-- "House passes H.R. 30, 220–211", and the number moves to the line under the headline (the site
-- shows it there when bill_name is set). Safe to re-run.
--
-- A name is the measure's short title, as Congress.gov or the House Clerk gives it. Many measures
-- have none, and their title is a description ("To amend title 5 ...", "Providing for consideration
-- of ...", "Expressing support for ..."); those keep their number in the headline, with the
-- description under it as before. activity_feed_bill_name() tells the two apart:
--   a name: ends in Act or Law (with a year, "of 2025" or ", 2026", or a numeral: "Act II"), or
--           "Act for Fiscal Year 2026"; or a short title of up to 80 characters that doesn't start
--           like a description (Laken Riley Act, Lulu's Law, GENIUS Act, LACA)
--   not a name: over 150 characters, holds a semicolon, ends in a full stop otherwise, starts with
--           To, A, An, The, On, Of, Relative, Resolution, Motion, Amendment, Confirmation, Cloture,
--           In the matter, Senate or House amendment, Conference report, or a word ending in -ing
--           (Providing, Expressing, Making, Censuring), or starts with a measure's number in any
--           spelling (H R 30 as the House Clerk writes it, H.R. 30, HR 30, S. 5)
-- The words of a name do go into the headline (unlike a vote's question, which never does); they're
-- the measure's title as published, the same text the line under the headline showed before.
--
-- Which name a row uses:
--   a House roll call: its own title when that's a name, as the Clerk gave it that day (a bill can be
--     renamed later; H.R. 6500 was voted on as one Act and renamed by the Senate), else the bill's
--   a Senate roll call: the bill's (the Senate's vote titles describe the motion, not the measure)
--   a bill_stage row: the bill's
--   a roll call with no linked measure: none
--
-- The view gains a bill_name column (null when the row has no name), and the two headline
-- functions take the name as a last argument. Postgres can't add a column to a materialized view,
-- so the view is dropped and built again, filled; the sync's next refresh is then concurrent as
-- before. refresh_activity_feed() names the view at run time, so it needs no change.

-- ---------------------------------------------------------------------------
-- A measure's title when it reads as a name, without a trailing full stop; null otherwise.
-- ---------------------------------------------------------------------------
create or replace function activity_feed_bill_name(p_title text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when t = '' or length(t) > 150 or t ~ ';' then null
    -- A measure's number in any spelling: H R 30 (the Clerk's), H.R. 30, HR 30, S. 5, H.J.Res. 4, S. Con. Res. 9.
    when t ~* '^[hs][. ]*((r|res|j[. ]*res|con[. ]*res)[. ]*)?\d+\M' then null
    -- A description that happens to end in a law's name: To repeal the Jones Act, A bill to amend the Clean Air Act.
    when t ~* '^(to|a bill|an act|a (joint |concurrent )?resolution|motion|senate amendment|house amendment|conference report|in the matter|of inquiry|relative to)\M' then null
    when t ~ '\m(Act|Law)((,| of) \d{4})?( [IVX]+)?\.?$' or t ~ '\mAct for Fiscal Years? \d{4}\.?$' then regexp_replace(t, '\.$', '')
    when t ~ '\.$' then null
    when t ~* '^(to|a|an|the|on|of|relative|resolution|joint resolution|concurrent resolution|motion|amendment|confirmation|cloture|in the matter|senate amendment|house amendment|conference report)\M' then null
    when t ~ '^[A-Z][a-z]+ing\M' then null
    when length(t) > 80 then null
    else t
  end
  from (select btrim(coalesce(p_title, '')) as t) x
$$;

-- ---------------------------------------------------------------------------
-- The headline functions, now with the name. Otherwise as in 20261208000000_activity_feed.sql.
-- ---------------------------------------------------------------------------

-- "Laken Riley Act passed the House", "S. 99 became law".
create or replace function activity_feed_stage_headline(p_bill_id text, p_stage text, p_detail text, p_chamber chamber, p_name text)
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
    coalesce(p_name, activity_feed_bill_label(p_bill_id), p_bill_id) as label,
    case p_chamber when 'house' then 'the House' when 'senate' then 'the Senate' end as house
  ) x
$$;

-- "Senate rejects cloture on Laken Riley Act, 47–51", "House passes H.R. 4321, 220–211". The verb comes
-- from the result (passed, failed, or not said), the object from the kind of question and the
-- measure's name or number; the question's own words are never copied. p_has_winner is for Speaker
-- elections: whether a candidate won a majority.
create or replace function activity_feed_vote_headline(
  p_chamber chamber, p_kind text, p_question text, p_result text, p_bill_id text, p_nomination boolean,
  p_yea int, p_nay int, p_roll int, p_has_winner boolean, p_name text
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
  -- The measure's name when it has one (p_name, from activity_feed_bill_name), else its number.
  label   text := coalesce(p_name, activity_feed_bill_label(p_bill_id));
  -- What the vote was about: the measure, else a nomination; null when the record names neither.
  subject text := coalesce(label, case when p_nomination then 'a nomination' end);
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

-- ---------------------------------------------------------------------------
-- The view, built again with bill_name. Columns as in 20261208000000_activity_feed.sql, plus:
--   bill_name   the measure's name when the headline uses it (see above); null otherwise, and the
--               headline then names the measure by its number
-- ---------------------------------------------------------------------------

drop materialized view if exists activity_feed;

create materialized view activity_feed as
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
    ) end,
    nm.bill_name
  ) as headline,
  left(v.title, 200) as title,
  left(v.question, 200) as question,
  left(v.result, 80) as result,
  v.roll_number,
  case when v.kind <> 'election' then (v.official_totals ->> 'yea')::int end as yea,
  case when v.kind <> 'election' then (v.official_totals ->> 'nay')::int end as nay,
  v.nomination_ref is not null as nomination,
  v.kind = 'election' as election,
  null::int as bill_count,
  nm.bill_name
from votes v
left join bills vb on vb.id = v.linked_bill_id
cross join lateral (
  -- A House roll call's title is the measure's name as the Clerk gave it that day (a bill can be
  -- renamed later); the Senate's titles describe the motion, so its votes take the bill's name.
  select case when v.linked_bill_id is not null then
    case when v.chamber = 'house' then coalesce(activity_feed_bill_name(v.title), activity_feed_bill_name(vb.title))
    else activity_feed_bill_name(vb.title) end
  end as bill_name
) nm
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
  activity_feed_stage_headline(b.id, b.status_stage, b.status_detail, s.chamber, activity_feed_bill_name(b.title)),
  left(b.title, 200),
  null::text,
  null::text,
  null::int,
  null::int,
  null::int,
  false,
  false,
  null::int,
  activity_feed_bill_name(b.title)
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
  d.n,
  null::text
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

-- The old headline functions; nothing uses them now.
drop function if exists activity_feed_stage_headline(text, text, text, chamber);
drop function if exists activity_feed_vote_headline(chamber, text, text, text, text, boolean, int, int, int, boolean);

revoke all on function activity_feed_bill_name(text) from public, anon, authenticated;
revoke all on function activity_feed_stage_headline(text, text, text, chamber, text) from public, anon, authenticated;
revoke all on function activity_feed_vote_headline(chamber, text, text, text, text, boolean, int, int, int, boolean, text) from public, anon, authenticated;

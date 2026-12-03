-- Vote tags: labels that pick out kinds of roll calls, for filtering the votes list and for the
-- vote page. Safe to re-run.
--
--   vote_tag_settings  one row: the margins the tags use. Change them with an update; the site shows
--                      the new tags within its cache time (an hour), with no refresh or deploy:
--                        update vote_tag_settings set close_max_switch_house = 12 where id = 1;
--   vote_tags          a plain view: one row per published yea-or-nay roll call (never a Speaker
--                      election), with the figures below and a boolean column per tag
--
-- Built on vote_party_sides (the party statistics view), so the tags follow its counts and change
-- when the sync refreshes it after runs that change votes.
--
-- Definitions (the /methodology page states them in words):
--   Outcome. passed is from the published result ("Passed", "Agreed to", "Confirmed", "Sustained",
--     "Well Taken", "Overridden", "Guilty" pass; "Rejected", "Failed", "Defeated", "Not Agreed to",
--     "Not Sustained", "Not Well Taken", "Veto Sustained", "Not Guilty" fail), so a tie the Vice
--     President broke counts the way the VP voted. A result in other words, or none, goes by the
--     majority the vote needed. A roll call with no yea or nay votes (a quorum call) gets no
--     outcome and no tags.
--   Switches to flip (switch_to_flip). The fewest members who, switching from the winning side to the
--     losing side, would have changed the result, given the majority the vote needed:
--       1/2 (and the House's votes with no stated majority): more yeas than nays; a tie fails
--       2/3: yeas at least twice the nays (two-thirds of those voting)
--       3/5: yeas at least three-fifths of the senators listed on the roll call (60 of 100); in the
--            House, three-fifths of those voting
--     A tie the Vice President broke is 1. It's unknown when it would take more switches than there
--     are members on the winning side (a cloture vote failing 58-1 with 41 absent). Where the result
--     doesn't match the majority the vote file states (it happens: a 3/5 vote shown as agreed to
--     51-48), it's unknown and the vote isn't close.
--   Crossovers. Democrats* and Republicans who voted yea or nay against their own party's side (as in
--     party statistics: an independent counts with the caucus they vote with). A party with no side
--     (a tie within it) has none.
--   close            switch_to_flip <= the chamber's margin in vote_tag_settings (10 House members,
--                    3 senators), and crossovers >= switch_to_flip: enough members actually crossed
--                    party lines that the result could realistically have gone the other way. A
--                    narrow party-line vote isn't close by this test.
--   party_line       a party unity vote with no crossovers: every Democrat* and Republican who voted
--                    yea or nay took their party's side, and the sides were opposite
--   bipartisan       most Democrats* and most Republicans took the same side
--   lopsided         the larger side had at least lopsided_share (90%) of the yea and nay votes
--   majority_lost    the majority party's side lost. The majority party is the one with more members
--                    listed on the roll call; with equal numbers (or a majority party with no side)
--                    there is none.
--   tie_breaker      the Vice President broke a tie
--
-- Size: a plain view, so nothing stored but the settings row.

-- ---------------------------------------------------------------------------
-- vote_tag_settings
-- ---------------------------------------------------------------------------

create table if not exists vote_tag_settings (
  id                      smallint primary key default 1 check (id = 1),
  close_max_switch_house  integer not null default 10 check (close_max_switch_house >= 1),
  close_max_switch_senate integer not null default 3 check (close_max_switch_senate >= 1),
  lopsided_share          numeric not null default 0.9 check (lopsided_share > 0.5 and lopsided_share <= 1),
  updated_at              timestamptz not null default now()
);

insert into vote_tag_settings (id) values (1) on conflict (id) do nothing;

create or replace function vote_tag_settings_touch() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists vote_tag_settings_touch on vote_tag_settings;
create trigger vote_tag_settings_touch before update on vote_tag_settings
  for each row execute function vote_tag_settings_touch();
revoke all on function vote_tag_settings_touch() from public, anon, authenticated;

alter table vote_tag_settings enable row level security;
drop policy if exists "public read" on vote_tag_settings;
create policy "public read" on vote_tag_settings for select to anon, authenticated using (true);

revoke all on vote_tag_settings from public, anon, authenticated;
grant select on vote_tag_settings to anon, authenticated;

-- ---------------------------------------------------------------------------
-- vote_tags
-- ---------------------------------------------------------------------------

create or replace view vote_tags with (security_invoker = true) as
with base as (
  select
    s.vote_id,
    s.congress,
    s.chamber,
    s.session,
    s.roll_number,
    s.voted_at,
    s.nomination,
    s.alignment,
    (s.d_yea + s.r_yea + s.other_yea)                                                       as yeas,
    (s.d_nay + s.r_nay + s.other_nay)                                                       as nays,
    (s.d_yea + s.d_nay + s.d_present + s.d_not_voting)                                      as d_listed,
    (s.r_yea + s.r_nay + s.r_present + s.r_not_voting)                                      as r_listed,
    (case s.d_side when 'yea' then s.d_nay when 'nay' then s.d_yea else 0 end)
      + (case s.r_side when 'yea' then s.r_nay when 'nay' then s.r_yea else 0 end)           as crossovers,
    s.d_side,
    s.r_side,
    coalesce(v.majority_required, '1/2')                                                    as majority_required,
    -- Yeas a 3/5 vote needs: three-fifths of the senators listed in the Senate (60 of 100, as
    -- Senate Rule XXII counts senators "duly chosen and sworn"), of those voting in the House.
    ceil(0.6 * case s.chamber when 'senate'
      then (s.d_yea + s.d_nay + s.d_present + s.d_not_voting + s.r_yea + s.r_nay + s.r_present + s.r_not_voting
            + s.other_yea + s.other_nay + s.other_present + s.other_not_voting)
      else (s.d_yea + s.r_yea + s.other_yea + s.d_nay + s.r_nay + s.other_nay) end)          as three_fifths,
    v.result,
    v.tie_breaker is not null                                                               as tie_breaker
  from vote_party_sides s
  join votes v on v.id = s.vote_id
),
outcome as (
  select
    b.*,
    case
      when b.yeas + b.nays = 0 then null
      -- Failing words first: "Veto Sustained" (an override that failed), "Not Agreed to", "Not Guilty".
      when b.result ~* '\m(veto sustained|reject|fail|defeat|not sustained|not well taken|not agreed|not passed|not guilty|not confirmed|not invoked)' then false
      when b.result ~* '\m(pass|agreed|confirm|sustained|well taken|overridden|guilty|adopted|invoked|ordered)' then true
      -- No result, or words not listed above: go by the majority the vote needed.
      when b.majority_required = '2/3' then b.yeas >= 2 * b.nays
      when b.majority_required = '3/5' then b.yeas >= b.three_fifths
      else b.yeas > b.nays
    end as passed,
    -- The rule's own outcome, to check the result against.
    case
      when b.majority_required = '2/3' then b.yeas >= 2 * b.nays
      when b.majority_required = '3/5' then b.yeas >= b.three_fifths
      else b.yeas > b.nays
    end as passes_rule,
    -- Switches to flip under the rule, from whichever side the rule says won.
    case
      when b.majority_required = '2/3' and b.yeas >= 2 * b.nays then floor((b.yeas - 2 * b.nays) / 3.0)::int + 1
      when b.majority_required = '2/3' then ceil((2 * b.nays - b.yeas) / 3.0)::int
      when b.majority_required = '3/5' and b.yeas >= b.three_fifths then (b.yeas - b.three_fifths)::int + 1
      when b.majority_required = '3/5' then (b.three_fifths - b.yeas)::int
      when b.yeas > b.nays then ceil((b.yeas - b.nays) / 2.0)::int
      else floor((b.nays - b.yeas) / 2.0)::int + 1
    end as rule_switch,
    case
      when b.r_listed > b.d_listed then b.r_side
      when b.d_listed > b.r_listed then b.d_side
    end as majority_side
  from base b
),
figures as (
  select
    o.*,
    case
      when o.passed is null then null
      when o.tie_breaker then 1
      -- Only members who voted on the winning side can switch; with many absences a 3/5 vote can
      -- need more switches than there are winners (cloture failing 58-1), and then it's unknown.
      when o.passed = o.passes_rule and o.rule_switch <= case when o.passed then o.yeas else o.nays end then o.rule_switch
    end as switch_to_flip
  from outcome o
)
select
  f.vote_id,
  f.congress,
  f.chamber,
  f.session,
  f.roll_number,
  f.voted_at,
  f.nomination,
  f.passed,
  f.yeas,
  f.nays,
  f.switch_to_flip,
  f.crossovers,
  (f.switch_to_flip is not null
    and f.switch_to_flip <= case f.chamber when 'house' then cfg.close_max_switch_house else cfg.close_max_switch_senate end
    and f.crossovers >= f.switch_to_flip)                                                   as close,
  (f.alignment = 'party_unity' and f.crossovers = 0)                                        as party_line,
  (f.alignment = 'bipartisan')                                                              as bipartisan,
  (f.yeas + f.nays > 0 and greatest(f.yeas, f.nays) >= cfg.lopsided_share * (f.yeas + f.nays)) as lopsided,
  (f.passed is not null and f.majority_side is not null and (f.majority_side = 'yea') <> f.passed) as majority_lost,
  f.tie_breaker
from figures f
cross join vote_tag_settings cfg;

revoke all on vote_tags from public, anon, authenticated;
grant select on vote_tags to anon, authenticated;

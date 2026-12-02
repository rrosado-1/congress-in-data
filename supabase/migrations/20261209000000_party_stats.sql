-- Phase 3, PR 9: party statistics (party unity votes, bipartisan votes, member unity scores, votes
-- against the party, missed votes). Safe to re-run.
--
-- Four materialized views, all built from published roll calls only (votes.status = 'published';
-- quarantined votes stay out, as row-level security hides them on the site) and never from Speaker
-- elections (votes.kind = 'election', whose choices are names, not yea or nay, and live in
-- election_votes anyway):
--
--   vote_party_sides     one row per roll call: each party's yea/nay/present/not-voting counts, each
--                        party's side, and whether it was a party unity vote, a bipartisan vote or
--                        neither
--   member_unity         one row per member, chamber, Congress, caucus and nomination flag: how often
--                        they took their party's side on party unity votes
--   party_defections     one row per yea or nay against the member's own party's side on a party unity
--                        vote
--   member_missed_votes  one row per member, chamber and Congress: roll calls the record lists them
--                        on, how many of those they didn't vote in, and whether the record lists them
--                        on every roll call while they served
--
-- and two plain views over them for the /parties page: party_vote_summary and party_unity_totals.
--
-- Definitions (the /methodology page states them in words):
--   Party groups. A member counts with member_votes.caucus_at_vote, the party they caucused with on
--     the day of the vote per congress-legislators (an independent who caucuses with a party counts
--     with it, whichever party; one with no caucus on record is "I", their own group). A member who
--     changes caucus mid-Congress counts with each caucus for the votes cast in it, so they have a
--     member_unity row per caucus.
--   A party's side. Democrats' (caucus D) side is yea if more of them voted yea than nay, nay if more
--     voted nay, and none on a tie or when none voted either way; the same for Republicans (R). Only
--     D and R have sides: other groups (an independent with no caucus) are counted in the other_*
--     columns and have no unity score.
--   Party unity vote: both parties have a side, and the sides are opposite.
--   Bipartisan vote: both parties have a side, and it's the same side.
--   Neither: at least one party has no side (a tie, or nobody in it voted yea or nay).
--   Unity score: with_party / (with_party + against_party) on party unity votes. Present and not
--     voting on those votes are counted apart (present, not_voting) and left out of the score.
--   Against the party: a yea or nay opposite the member's own party's side on a party unity vote.
--   Missed votes: not_voting / roll_calls, where roll_calls counts the roll calls the chamber's
--     record lists the member on. A sitting member who doesn't vote is listed as Not Voting, so for
--     a voting member this is every roll call in their chamber while they served (a member who
--     joined or left mid-Congress counts only from their first to their last listed roll call; a
--     vacant seat counts against no one). Two kinds of member aren't listed on every roll call, and
--     coverage says which:
--       some_roll_calls   delegates and the Resident Commissioner, listed only on the roll calls
--                         they may vote in; their rate is over those roll calls
--       only_when_voting  the Speaker, whom the House record lists only when the Speaker votes, so
--                         the record shows no missed votes; the site shows no missed-vote rate
--     Neither is a list of names. A delegate is anyone holding a House seat for DC, Puerto Rico,
--     Guam, the Virgin Islands, American Samoa or the Northern Mariana Islands (terms.state), the
--     six seats the law gives a delegate or the Resident Commissioner; member_votes.state_at_vote
--     can't tell, since the Clerk's files give these members no state ('XX'). A delegate who hasn't
--     missed a vote yet, as at the start of a Congress, is still a delegate. The Speaker is found
--     from the record: a member of a state's seat whom the record leaves off some roll calls between
--     their first and last listed one (unlisted_roll_calls > 0), and who is never listed as Not
--     Voting. A member left off some roll calls who is also listed as Not Voting on others (a member
--     who was Speaker for part of the Congress, or a vote file that left a sitting member out) is
--     some_roll_calls, with a rate over the roll calls that list them. So a new Speaker or delegate
--     in the 120th Congress needs no change here.
--     Roll calls are put in order by time, then session and roll number (vote_party_sides.roll_order),
--     not by time alone: votes.voted_at is to the minute, and two roll calls can share a minute.
--   Nominations. Every row carries nomination (votes.nomination_ref is not null) so the site can
--     leave nomination votes out of party statistics by default and add them back on request;
--     member_unity and the summaries are split by it.
--
-- Materialized views have no row-level security, so each view's definition keeps only published
-- votes and public columns. Visitors may select from them and nothing else; only the sync refreshes
-- them, through refresh_party_stats(), after runs that changed votes (packages/sync/src/party-stats.ts).
--
-- Size: a synthetic Congress like the 119th (about 1,650 roll calls, 400,000 member positions)
-- makes about 1,650 rows of vote_party_sides, 650 of member_unity, 550 of member_missed_votes and
-- 9,000 of party_defections, under 3 MB with indexes; supabase/tests/party_stats.sql measures it and
-- fails above 4 MB.

-- ---------------------------------------------------------------------------
-- vote_party_sides
-- ---------------------------------------------------------------------------

create materialized view if not exists vote_party_sides as
with counts as (
  select
    mv.vote_id,
    count(*) filter (where mv.caucus_at_vote = 'D' and mv.position = 'yea')::int        as d_yea,
    count(*) filter (where mv.caucus_at_vote = 'D' and mv.position = 'nay')::int        as d_nay,
    count(*) filter (where mv.caucus_at_vote = 'D' and mv.position = 'present')::int    as d_present,
    count(*) filter (where mv.caucus_at_vote = 'D' and mv.position = 'not_voting')::int as d_not_voting,
    count(*) filter (where mv.caucus_at_vote = 'R' and mv.position = 'yea')::int        as r_yea,
    count(*) filter (where mv.caucus_at_vote = 'R' and mv.position = 'nay')::int        as r_nay,
    count(*) filter (where mv.caucus_at_vote = 'R' and mv.position = 'present')::int    as r_present,
    count(*) filter (where mv.caucus_at_vote = 'R' and mv.position = 'not_voting')::int as r_not_voting,
    count(*) filter (where mv.caucus_at_vote not in ('D', 'R') and mv.position = 'yea')::int        as other_yea,
    count(*) filter (where mv.caucus_at_vote not in ('D', 'R') and mv.position = 'nay')::int        as other_nay,
    count(*) filter (where mv.caucus_at_vote not in ('D', 'R') and mv.position = 'present')::int    as other_present,
    count(*) filter (where mv.caucus_at_vote not in ('D', 'R') and mv.position = 'not_voting')::int as other_not_voting
  from member_votes mv
  group by mv.vote_id
),
sides as (
  select
    v.id as vote_id,
    v.congress,
    v.chamber,
    v.session,
    v.roll_number,
    v.voted_at,
    v.nomination_ref is not null as nomination,
    coalesce(c.d_yea, 0) as d_yea, coalesce(c.d_nay, 0) as d_nay,
    coalesce(c.d_present, 0) as d_present, coalesce(c.d_not_voting, 0) as d_not_voting,
    coalesce(c.r_yea, 0) as r_yea, coalesce(c.r_nay, 0) as r_nay,
    coalesce(c.r_present, 0) as r_present, coalesce(c.r_not_voting, 0) as r_not_voting,
    coalesce(c.other_yea, 0) as other_yea, coalesce(c.other_nay, 0) as other_nay,
    coalesce(c.other_present, 0) as other_present, coalesce(c.other_not_voting, 0) as other_not_voting,
    case when coalesce(c.d_yea, 0) > coalesce(c.d_nay, 0) then 'yea'::vote_position
         when coalesce(c.d_nay, 0) > coalesce(c.d_yea, 0) then 'nay'::vote_position end as d_side,
    case when coalesce(c.r_yea, 0) > coalesce(c.r_nay, 0) then 'yea'::vote_position
         when coalesce(c.r_nay, 0) > coalesce(c.r_yea, 0) then 'nay'::vote_position end as r_side
  from votes v
  left join counts c on c.vote_id = v.id
  where v.status = 'published' and v.kind <> 'election'
)
select
  s.*,
  case
    when s.d_side is null or s.r_side is null then 'neither'
    when s.d_side = s.r_side then 'bipartisan'
    else 'party_unity'
  end as alignment,
  -- The roll call's place in its chamber and Congress, 1 for the first: by time, then session and
  -- roll number, since voted_at is to the minute and two roll calls can share one.
  row_number() over (partition by s.congress, s.chamber order by s.voted_at, s.session, s.roll_number)::int as roll_order
from sides s
with data;

create unique index if not exists vote_party_sides_vote_idx on vote_party_sides (vote_id);
create index if not exists vote_party_sides_chamber_idx on vote_party_sides (congress, chamber, voted_at desc);
create index if not exists vote_party_sides_alignment_idx on vote_party_sides (congress, alignment, voted_at desc);

-- ---------------------------------------------------------------------------
-- member_unity. A member with no party unity votes in a group has no row for it (score unknown).
-- ---------------------------------------------------------------------------

create materialized view if not exists member_unity as
select
  s.congress,
  s.chamber,
  mv.bioguide_id,
  mv.caucus_at_vote as caucus,
  s.nomination,
  count(*)::int                                                                        as unity_votes,
  count(*) filter (where mv.position = own.side)::int                                  as with_party,
  count(*) filter (where mv.position in ('yea', 'nay') and mv.position <> own.side)::int as against_party,
  count(*) filter (where mv.position = 'present')::int                                 as present,
  count(*) filter (where mv.position = 'not_voting')::int                              as not_voting,
  -- An independent counted with this caucus (the site marks them *).
  bool_or(mv.party_at_vote <> mv.caucus_at_vote)                                       as independent,
  max(s.voted_at)                                                                      as last_voted_at
from member_votes mv
join vote_party_sides s on s.vote_id = mv.vote_id and s.alignment = 'party_unity'
cross join lateral (
  select case mv.caucus_at_vote when 'D' then s.d_side when 'R' then s.r_side end as side
) own
where own.side is not null
group by s.congress, s.chamber, mv.bioguide_id, mv.caucus_at_vote, s.nomination
with data;

create unique index if not exists member_unity_key_idx on member_unity (congress, chamber, bioguide_id, caucus, nomination);
create index if not exists member_unity_member_idx on member_unity (bioguide_id);

-- ---------------------------------------------------------------------------
-- party_defections: who voted against their party's side on a party unity vote.
-- ---------------------------------------------------------------------------

create materialized view if not exists party_defections as
select
  mv.vote_id,
  mv.bioguide_id,
  s.congress,
  s.chamber,
  s.voted_at,
  s.nomination,
  mv.caucus_at_vote as caucus,
  mv.party_at_vote,
  mv.position,
  own.side as party_side
from member_votes mv
join vote_party_sides s on s.vote_id = mv.vote_id and s.alignment = 'party_unity'
cross join lateral (
  select case mv.caucus_at_vote when 'D' then s.d_side when 'R' then s.r_side end as side
) own
where own.side is not null and mv.position in ('yea', 'nay') and mv.position <> own.side
with data;

create unique index if not exists party_defections_key_idx on party_defections (vote_id, bioguide_id);
create index if not exists party_defections_member_idx on party_defections (bioguide_id, voted_at desc);
create index if not exists party_defections_recent_idx on party_defections (congress, chamber, voted_at desc);

-- ---------------------------------------------------------------------------
-- member_missed_votes. span_roll_calls counts the chamber's roll calls from the member's first listed
-- one to their last (by roll_order); unlisted_roll_calls the ones among them that don't list the
-- member; delegate_seat whether they held one of the six delegate seats in that span (see the top).
-- ---------------------------------------------------------------------------

create materialized view if not exists member_missed_votes as
with listed as (
  select
    s.congress,
    s.chamber,
    mv.bioguide_id,
    count(*)::int                                                         as roll_calls,
    count(*) filter (where mv.position = 'yea')::int                      as yea,
    count(*) filter (where mv.position = 'nay')::int                      as nay,
    count(*) filter (where mv.position = 'present')::int                  as present,
    count(*) filter (where mv.position = 'not_voting')::int               as not_voting,
    count(*) filter (where s.nomination)::int                             as nomination_roll_calls,
    count(*) filter (where s.nomination and mv.position = 'not_voting')::int as nomination_not_voting,
    min(s.voted_at)                                                       as first_voted_at,
    max(s.voted_at)                                                       as last_voted_at,
    bool_or(mv.party_at_vote <> mv.caucus_at_vote)                        as independent,
    max(s.roll_order) - min(s.roll_order) + 1                             as span_roll_calls
  from member_votes mv
  join vote_party_sides s on s.vote_id = mv.vote_id
  group by s.congress, s.chamber, mv.bioguide_id
),
seats as (
  select
    l.*,
    l.span_roll_calls - l.roll_calls as unlisted_roll_calls,
    l.chamber = 'house' and exists (
      select 1 from terms t
      where t.bioguide_id = l.bioguide_id and t.chamber = 'house'
        and t.state in ('DC', 'PR', 'GU', 'VI', 'AS', 'MP')
        and t.start_date <= (l.last_voted_at at time zone 'America/New_York')::date
        and (t.end_date is null or t.end_date >= (l.first_voted_at at time zone 'America/New_York')::date)
    ) as delegate_seat
  from listed l
)
select
  s.*,
  case
    when s.delegate_seat then 'some_roll_calls'
    when s.unlisted_roll_calls = 0 then 'every_roll_call'
    when s.not_voting = 0 then 'only_when_voting'
    else 'some_roll_calls'
  end as coverage
from seats s
with data;

create unique index if not exists member_missed_votes_key_idx on member_missed_votes (congress, chamber, bioguide_id);
create index if not exists member_missed_votes_member_idx on member_missed_votes (bioguide_id);

-- ---------------------------------------------------------------------------
-- Summaries for the /parties page. Plain views over the materialized ones, so they're as fresh as
-- the last refresh and cost nothing to store. security_invoker: they read as the visitor, who may
-- read the views underneath.
-- ---------------------------------------------------------------------------

create or replace view party_vote_summary with (security_invoker = true) as
select
  congress,
  chamber,
  nomination,
  count(*)::int                                            as roll_calls,
  count(*) filter (where alignment = 'party_unity')::int   as party_unity_votes,
  count(*) filter (where alignment = 'bipartisan')::int    as bipartisan_votes,
  count(*) filter (where alignment = 'neither')::int       as neither_votes
from vote_party_sides
group by congress, chamber, nomination;

-- Pooled over the party's members: the share of all their yeas and nays on party unity votes that
-- took the party's side, and members, the number of members with at least one such vote.
create or replace view party_unity_totals with (security_invoker = true) as
select
  congress,
  chamber,
  caucus,
  nomination,
  count(distinct bioguide_id)::int as members,
  sum(with_party)::int             as with_party,
  sum(against_party)::int          as against_party,
  sum(present)::int                as present,
  sum(not_voting)::int             as not_voting
from member_unity
group by congress, chamber, caucus, nomination;

-- Visitors read them, and nothing else (Supabase grants new objects to anon by default).
revoke all on vote_party_sides, member_unity, party_defections, member_missed_votes, party_vote_summary, party_unity_totals
  from public, anon, authenticated;
grant select on vote_party_sides, member_unity, party_defections, member_missed_votes, party_vote_summary, party_unity_totals
  to anon, authenticated;

-- ---------------------------------------------------------------------------
-- The sync's refresh: vote_party_sides first, since the other three are built on it, all in one
-- transaction, so visitors see either the old figures or the new ones, never a mix. Concurrent, so
-- visitors keep reading while it runs; a view that has never been filled (created or reset WITH NO
-- DATA) can't be refreshed concurrently, so that refresh is a plain one. Security definer, so the
-- sync could call it as a role that doesn't own the views; nobody else may.
-- ---------------------------------------------------------------------------

create or replace function refresh_party_stats()
returns table (view_name text, refreshed_concurrently boolean, view_rows bigint)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_view text;
  v_populated boolean;
begin
  foreach v_view in array array['vote_party_sides', 'member_unity', 'party_defections', 'member_missed_votes'] loop
    select c.relispopulated into v_populated
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = v_view and c.relkind = 'm';
    if v_populated is null then
      raise exception '% does not exist; apply the party statistics migration', v_view;
    end if;
    if v_populated then
      execute format('refresh materialized view concurrently public.%I', v_view);
    else
      execute format('refresh materialized view public.%I', v_view);
    end if;
    view_name := v_view;
    refreshed_concurrently := v_populated;
    execute format('select count(*) from public.%I', v_view) into view_rows;
    return next;
  end loop;
end;
$$;

revoke all on function refresh_party_stats() from public, anon, authenticated;

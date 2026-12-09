-- Vote similarity: on each member page, the members of the same chamber they voted with most and
-- least often in a Congress. Safe to re-run.
--
-- One materialized view, member_similarity, built from the same published roll calls as the party
-- statistics (vote_party_sides: no quarantined votes, no Speaker elections), and refreshed with them
-- by refresh_party_stats(), which this migration extends.
--
-- Definitions (the /methodology page states them in words):
--   Pairs. Two members of the same chamber in the same Congress. Members are never compared across
--     chambers or Congresses.
--   Shared votes. The roll calls on which both members voted yea or nay. Present and not voting
--     count neither for nor against: a roll call where either of them answered present or didn't
--     vote isn't a shared vote.
--   Agreement. The shared votes on which they voted the same way, divided by all their shared votes.
--   Minimum. A pair is compared only once it has at least 50 shared votes, so a member who served
--     a few weeks, or the start of a new Congress, doesn't produce 100% from a handful of votes.
--   Most alike. The 5 compared members with the highest agreement; ties go to the pair with more
--     shared votes, then to the lower Bioguide ID, so the order never changes between refreshes.
--   Least alike. Among the members not in the most-alike list, the 5 with the lowest agreement,
--     ties broken the same way (a member compared with 9 or fewer others gets fewer than 5 here).
--   Nominations. nomination = false counts every roll call except nomination votes (the site's
--     default, as for party statistics); nomination = true counts them too. In a chamber with no
--     nomination votes (so far, the House) the two are the same.
--   The other member's party. other_party and other_caucus are from the other member's last roll call
--     in the chamber that Congress; the site marks an independent counted with a party (party I,
--     caucus D or R) with *.
--
-- How it's worked out. Each member's yeas and nays in a chamber and Congress become two bit strings,
-- one bit per roll call in vote_party_sides.roll_order; a pair's shared votes and agreements are then
-- bit counts of ANDs, so every pair in the House (about 200,000) takes under a second instead of a
-- join of 400,000 member positions with themselves.
--
-- Size: 20 rows a member at most (5 + 5, with and without nominations), about 11,000 rows for a
-- Congress like the 119th, around 1.5 MB with indexes; supabase/tests/party_stats.sql measures it.

-- ---------------------------------------------------------------------------
-- vote_bits(positions, len): a bit string of len bits with bit p set (1-based, from the left) for each
-- p in positions. Null positions (no such votes) give all zeros.
-- ---------------------------------------------------------------------------

create or replace function vote_bits(positions int[], len int)
returns varbit
language plpgsql
immutable
parallel safe
set search_path = pg_catalog, pg_temp
as $$
declare
  b varbit := repeat('0', greatest(len, 0))::varbit;
  p int;
begin
  foreach p in array coalesce(positions, '{}'::int[]) loop
    b := set_bit(b, p - 1, 1);
  end loop;
  return b;
end;
$$;

revoke all on function vote_bits(int[], int) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- member_similarity
-- ---------------------------------------------------------------------------

create materialized view if not exists member_similarity as
with chambers as (
  -- One row per Congress and chamber: how many roll calls, and which aren't nominations.
  select
    congress,
    chamber,
    max(roll_order) as roll_calls,
    vote_bits(array_agg(roll_order) filter (where not nomination), max(roll_order)) as not_nomination
  from vote_party_sides
  group by congress, chamber
),
bits as (
  select
    s.congress,
    s.chamber,
    mv.bioguide_id,
    vote_bits(array_agg(s.roll_order) filter (where mv.position = 'yea'), c.roll_calls) as yea,
    vote_bits(array_agg(s.roll_order) filter (where mv.position = 'nay'), c.roll_calls) as nay,
    (array_agg(mv.party_at_vote order by s.roll_order desc))[1]  as party,
    (array_agg(mv.caucus_at_vote order by s.roll_order desc))[1] as caucus
  from member_votes mv
  join vote_party_sides s on s.vote_id = mv.vote_id
  join chambers c on c.congress = s.congress and c.chamber = s.chamber
  group by s.congress, s.chamber, mv.bioguide_id, c.roll_calls
),
pairs as (
  select
    a.congress,
    a.chamber,
    a.bioguide_id,
    b.bioguide_id as other_bioguide_id,
    b.party       as other_party,
    b.caucus      as other_caucus,
    (a.yea | a.nay) & (b.yea | b.nay)   as shared,
    (a.yea & b.yea) | (a.nay & b.nay)   as agreed,
    c.not_nomination
  from bits a
  join bits b on b.congress = a.congress and b.chamber = a.chamber and b.bioguide_id <> a.bioguide_id
  join chambers c on c.congress = a.congress and c.chamber = a.chamber
),
counted as (
  select
    p.congress, p.chamber, p.bioguide_id, p.other_bioguide_id, p.other_party, p.other_caucus,
    n.nomination,
    case when n.nomination then bit_count(p.shared) else bit_count(p.shared & p.not_nomination) end::int as shared_votes,
    case when n.nomination then bit_count(p.agreed) else bit_count(p.agreed & p.not_nomination) end::int as agreed_votes
  from pairs p
  cross join (values (false), (true)) n (nomination)
),
ranked as (
  select
    c.*,
    count(*) over (partition by c.congress, c.chamber, c.bioguide_id, c.nomination)::int as compared,
    row_number() over (
      partition by c.congress, c.chamber, c.bioguide_id, c.nomination
      order by c.agreed_votes::numeric / c.shared_votes desc, c.shared_votes desc, c.other_bioguide_id
    ) as most_rank
  from counted c
  where c.shared_votes >= 50
),
least as (
  -- Ranked among those left once the most-alike 5 are taken, so this list is full whenever
  -- 10 or more members were compared.
  select
    r.*,
    row_number() over (
      partition by r.congress, r.chamber, r.bioguide_id, r.nomination
      order by r.agreed_votes::numeric / r.shared_votes, r.shared_votes desc, r.other_bioguide_id
    ) as least_rank
  from ranked r
  where r.most_rank > 5
)
select congress, chamber, bioguide_id, nomination, 'most' as list, most_rank::smallint as rank,
  other_bioguide_id, other_party, other_caucus, shared_votes, agreed_votes, compared
from ranked
where most_rank <= 5
union all
select congress, chamber, bioguide_id, nomination, 'least' as list, least_rank::smallint as rank,
  other_bioguide_id, other_party, other_caucus, shared_votes, agreed_votes, compared
from least
where least_rank <= 5
with data;

create unique index if not exists member_similarity_key_idx on member_similarity (bioguide_id, congress, chamber, nomination, list, rank);

revoke all on member_similarity from public, anon, authenticated;
grant select on member_similarity to anon, authenticated;

-- ---------------------------------------------------------------------------
-- The sync's refresh, now with member_similarity last (it reads vote_party_sides). Otherwise as in
-- 20261209000000_party_stats.sql: one transaction, concurrent once a view has been filled.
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
  foreach v_view in array array['vote_party_sides', 'member_unity', 'party_defections', 'member_missed_votes', 'member_similarity'] loop
    select c.relispopulated into v_populated
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = v_view and c.relkind = 'm';
    if v_populated is null then
      raise exception '% does not exist; apply the party statistics migrations', v_view;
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

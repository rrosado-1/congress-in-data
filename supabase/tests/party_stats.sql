-- Asserts the party statistics after migrations (run by CI's migrations job): visitors can read the
-- views and nothing else, the refresh fills views that were never filled and is concurrent after
-- that, a small House and Senate give the figures the definitions say, and a synthetic Congress the
-- size of the 119th stays under 4 MB (2 MB more for member_similarity). Case-by-case checks are in packages/sync/test/party-stats-sql.test.ts.
-- Each check raises an exception on failure; everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

-- Privileges: select on the views, nothing else; the refresh is the sync's alone.
do $$
declare
  r text;
  v text;
  p text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    foreach v in array array['vote_party_sides', 'member_unity', 'party_defections', 'member_missed_votes', 'member_similarity', 'party_vote_summary', 'party_unity_totals'] loop
      if not has_table_privilege(r, v, 'select') then raise exception '% cannot read %', r, v; end if;
      foreach p in array array['insert', 'update', 'delete', 'truncate', 'references', 'trigger'] loop
        if has_table_privilege(r, v, p) then raise exception '% has % on %', r, p, v; end if;
      end loop;
      -- Postgres 17's MAINTAIN privilege allows REFRESH; Supabase's default grants would include it.
      if current_setting('server_version_num')::int >= 170000 then
        execute format('select has_table_privilege(%L, %L, %L)', r, v, 'MAINTAIN') into p;
        if p::boolean then raise exception '% has MAINTAIN on %', r, v; end if;
      end if;
    end loop;
    if has_function_privilege(r, 'refresh_party_stats()', 'execute') then raise exception '% can execute refresh_party_stats()', r; end if;
    if has_function_privilege(r, 'vote_bits(int[], int)', 'execute') then raise exception '% can execute vote_bits()', r; end if;
  end loop;
  if (select not prosecdef from pg_proc where oid = 'refresh_party_stats()'::regprocedure) then
    raise exception 'refresh_party_stats should be security definer';
  end if;
  if not exists (select 1 from pg_proc where oid = 'refresh_party_stats()'::regprocedure and 'search_path=public, pg_temp' = any(proconfig)) then
    raise exception 'refresh_party_stats should fix its search_path';
  end if;
  foreach v in array array['vote_party_sides', 'member_unity', 'party_defections', 'member_missed_votes', 'member_similarity'] loop
    if not exists (select 1 from pg_indexes where tablename = v and indexdef like 'CREATE UNIQUE INDEX%') then
      raise exception '% needs a unique index for concurrent refreshes', v;
    end if;
  end loop;
  foreach v in array array['party_vote_summary', 'party_unity_totals'] loop
    if not exists (select 1 from pg_class where relname = v and 'security_invoker=true' = any(reloptions)) then
      raise exception '% should be security_invoker', v;
    end if;
  end loop;
end $$;

-- A small House: Democrats D1-D4, an independent counted with them (DI), Republicans R1-R4, an
-- independent counted with them (RI), an independent with no caucus (IND), a member who moves from
-- the Democrats to the Republicans before roll call 5 (SW), a Speaker the record lists only when
-- voting (SPK), a delegate listed on some roll calls (DEL), a delegate who hasn't missed one yet
-- (DL2, which the record alone would take for a Speaker), a member who was Speaker for part of the
-- Congress and missed a vote otherwise (PTS), and a member sworn in before roll call 4 (NEW). A small
-- Senate: SD1, SD2, an independent with the Democrats (SI), SR1, SR2, and a senator sworn in between
-- two roll calls taken in the same minute (SNW).
insert into members (bioguide_id, first_name, last_name, full_name)
select id, id, id, id from unnest(array['T000D01', 'T000D02', 'T000D03', 'T000D04', 'T000DI1', 'T000R01', 'T000R02', 'T000R03', 'T000R04',
  'T000RI1', 'T000IND', 'T000SW1', 'T000SPK', 'T000DEL', 'T000DL2', 'T000PTS', 'T000NEW', 'T000SD1', 'T000SD2', 'T000SI1', 'T000SR1',
  'T000SR2', 'T000SNW']) id;

-- Delegates are known by their seat (terms.state), not by the record; PTS holds a state's seat.
insert into terms (bioguide_id, chamber, start_date, end_date, state, district, party) values
  ('T000DEL', 'house', '2031-01-03', '2033-01-03', 'VI', 0, 'Democrat'),
  ('T000DL2', 'house', '2031-01-03', '2033-01-03', 'GU', 0, 'Democrat'),
  ('T000PTS', 'house', '2031-01-03', '2033-01-03', 'TX', 1, 'Republican');

insert into votes (id, chamber, congress, session, roll_number, voted_at, question, result, nomination_ref, official_totals, status, kind, source_url)
select id, ch::chamber, 999, 1, roll, at, 'On Passage', 'Passed', nom, '{}'::jsonb, st::publish_status, k, 'https://example.test/' || id
from (values
  ('h-999-1-1', 'house', 1, timestamptz '2031-01-10 15:00+00', null, 'published', 'roll_call'),
  ('h-999-1-2', 'house', 2, timestamptz '2031-01-11 15:00+00', null, 'published', 'roll_call'),
  ('h-999-1-3', 'house', 3, timestamptz '2031-01-12 15:00+00', null, 'published', 'roll_call'),
  ('h-999-1-4', 'house', 4, timestamptz '2031-01-13 15:00+00', null, 'published', 'roll_call'),
  ('h-999-1-5', 'house', 5, timestamptz '2031-01-14 15:00+00', null, 'published', 'roll_call'),
  ('h-999-1-6', 'house', 6, timestamptz '2031-01-15 15:00+00', null, 'quarantined', 'roll_call'),
  ('h-999-1-7', 'house', 7, timestamptz '2031-01-03 18:00+00', null, 'published', 'election'),
  ('s-999-1-1', 'senate', 1, timestamptz '2031-01-10 16:00+00', 'PN9', 'published', 'roll_call'),
  ('s-999-1-2', 'senate', 2, timestamptz '2031-01-11 16:00+00', null, 'published', 'roll_call'),
  -- Two roll calls in the same minute; SNW is sworn in between them.
  ('s-999-1-3', 'senate', 3, timestamptz '2031-01-12 16:00+00', null, 'published', 'roll_call'),
  ('s-999-1-4', 'senate', 4, timestamptz '2031-01-12 16:00+00', null, 'published', 'roll_call')
) x (id, ch, roll, at, nom, st, k);

-- Each member's position: party_at_vote, caucus_at_vote, position.
insert into member_votes (vote_id, bioguide_id, position, raw_position, party_at_vote, caucus_at_vote, state_at_vote)
select vote_id, 'T000' || who, pos::vote_position, pos, party, caucus, 'XX'
from (values
  -- 1: Democrats nay (D04 breaks), Republicans yea (R04 breaks): party unity.
  ('h-999-1-1', 'D01', 'D', 'D', 'nay'), ('h-999-1-1', 'D02', 'D', 'D', 'nay'), ('h-999-1-1', 'D03', 'D', 'D', 'nay'),
  ('h-999-1-1', 'D04', 'D', 'D', 'yea'), ('h-999-1-1', 'DI1', 'I', 'D', 'nay'), ('h-999-1-1', 'SW1', 'D', 'D', 'nay'),
  ('h-999-1-1', 'R01', 'R', 'R', 'yea'), ('h-999-1-1', 'R02', 'R', 'R', 'yea'), ('h-999-1-1', 'R03', 'R', 'R', 'yea'),
  ('h-999-1-1', 'R04', 'R', 'R', 'nay'), ('h-999-1-1', 'RI1', 'I', 'R', 'yea'), ('h-999-1-1', 'IND', 'I', 'I', 'yea'),
  ('h-999-1-1', 'SPK', 'R', 'R', 'yea'), ('h-999-1-1', 'PTS', 'R', 'R', 'not_voting'),
  -- 2: nearly everyone yea: bipartisan (RI1's nay is no defection there).
  ('h-999-1-2', 'D01', 'D', 'D', 'yea'), ('h-999-1-2', 'D02', 'D', 'D', 'yea'), ('h-999-1-2', 'D03', 'D', 'D', 'yea'),
  ('h-999-1-2', 'D04', 'D', 'D', 'yea'), ('h-999-1-2', 'DI1', 'I', 'D', 'yea'), ('h-999-1-2', 'SW1', 'D', 'D', 'yea'),
  ('h-999-1-2', 'R01', 'R', 'R', 'yea'), ('h-999-1-2', 'R02', 'R', 'R', 'yea'), ('h-999-1-2', 'R03', 'R', 'R', 'not_voting'),
  ('h-999-1-2', 'R04', 'R', 'R', 'yea'), ('h-999-1-2', 'RI1', 'I', 'R', 'nay'), ('h-999-1-2', 'IND', 'I', 'I', 'present'),
  ('h-999-1-2', 'DL2', 'D', 'D', 'yea'),
  -- 3: Democrats tied 3-3: neither.
  ('h-999-1-3', 'D01', 'D', 'D', 'yea'), ('h-999-1-3', 'D02', 'D', 'D', 'yea'), ('h-999-1-3', 'D03', 'D', 'D', 'nay'),
  ('h-999-1-3', 'D04', 'D', 'D', 'nay'), ('h-999-1-3', 'DI1', 'I', 'D', 'yea'), ('h-999-1-3', 'SW1', 'D', 'D', 'not_voting'),
  ('h-999-1-3', 'DEL', 'D', 'D', 'nay'),
  ('h-999-1-3', 'R01', 'R', 'R', 'yea'), ('h-999-1-3', 'R02', 'R', 'R', 'yea'), ('h-999-1-3', 'R03', 'R', 'R', 'yea'),
  ('h-999-1-3', 'R04', 'R', 'R', 'yea'), ('h-999-1-3', 'RI1', 'I', 'R', 'yea'), ('h-999-1-3', 'IND', 'I', 'I', 'nay'),
  ('h-999-1-3', 'PTS', 'R', 'R', 'yea'),
  -- 4: Democrats yea, Republicans nay; NEW's first roll call.
  ('h-999-1-4', 'D01', 'D', 'D', 'yea'), ('h-999-1-4', 'D02', 'D', 'D', 'yea'), ('h-999-1-4', 'D03', 'D', 'D', 'yea'),
  ('h-999-1-4', 'D04', 'D', 'D', 'yea'), ('h-999-1-4', 'DI1', 'I', 'D', 'yea'), ('h-999-1-4', 'SW1', 'D', 'D', 'yea'),
  ('h-999-1-4', 'R01', 'R', 'R', 'nay'), ('h-999-1-4', 'R02', 'R', 'R', 'nay'), ('h-999-1-4', 'R03', 'R', 'R', 'nay'),
  ('h-999-1-4', 'R04', 'R', 'R', 'nay'), ('h-999-1-4', 'RI1', 'I', 'R', 'present'), ('h-999-1-4', 'NEW', 'R', 'R', 'nay'),
  ('h-999-1-4', 'IND', 'I', 'I', 'not_voting'), ('h-999-1-4', 'DL2', 'D', 'D', 'yea'),
  -- 5: SW1 now counts with the Republicans and votes against them.
  ('h-999-1-5', 'D01', 'D', 'D', 'nay'), ('h-999-1-5', 'D02', 'D', 'D', 'nay'), ('h-999-1-5', 'D03', 'D', 'D', 'nay'),
  ('h-999-1-5', 'D04', 'D', 'D', 'not_voting'), ('h-999-1-5', 'DI1', 'I', 'D', 'nay'), ('h-999-1-5', 'DEL', 'D', 'D', 'not_voting'),
  ('h-999-1-5', 'R01', 'R', 'R', 'yea'), ('h-999-1-5', 'R02', 'R', 'R', 'yea'), ('h-999-1-5', 'R03', 'R', 'R', 'yea'),
  ('h-999-1-5', 'R04', 'R', 'R', 'yea'), ('h-999-1-5', 'RI1', 'I', 'R', 'yea'), ('h-999-1-5', 'NEW', 'R', 'R', 'yea'),
  ('h-999-1-5', 'SW1', 'R', 'R', 'nay'), ('h-999-1-5', 'SPK', 'R', 'R', 'yea'), ('h-999-1-5', 'IND', 'I', 'I', 'yea'),
  -- 6: quarantined; counts nowhere.
  ('h-999-1-6', 'D01', 'D', 'D', 'yea'), ('h-999-1-6', 'R01', 'R', 'R', 'nay'), ('h-999-1-6', 'SPK', 'R', 'R', 'not_voting'),
  -- Senate 1: a nomination, party unity, SD2 breaks.
  ('s-999-1-1', 'SD1', 'D', 'D', 'nay'), ('s-999-1-1', 'SD2', 'D', 'D', 'yea'), ('s-999-1-1', 'SI1', 'I', 'D', 'nay'),
  ('s-999-1-1', 'SR1', 'R', 'R', 'yea'), ('s-999-1-1', 'SR2', 'R', 'R', 'yea'),
  -- Senate 2: bipartisan.
  ('s-999-1-2', 'SD1', 'D', 'D', 'yea'), ('s-999-1-2', 'SD2', 'D', 'D', 'yea'), ('s-999-1-2', 'SI1', 'I', 'D', 'not_voting'),
  ('s-999-1-2', 'SR1', 'R', 'R', 'yea'), ('s-999-1-2', 'SR2', 'R', 'R', 'yea'),
  -- Senate 3 and 4, in the same minute: bipartisan; SNW is listed from 4 on.
  ('s-999-1-3', 'SD1', 'D', 'D', 'yea'), ('s-999-1-3', 'SD2', 'D', 'D', 'yea'), ('s-999-1-3', 'SI1', 'I', 'D', 'yea'),
  ('s-999-1-3', 'SR1', 'R', 'R', 'yea'), ('s-999-1-3', 'SR2', 'R', 'R', 'yea'),
  ('s-999-1-4', 'SD1', 'D', 'D', 'yea'), ('s-999-1-4', 'SD2', 'D', 'D', 'yea'), ('s-999-1-4', 'SI1', 'I', 'D', 'yea'),
  ('s-999-1-4', 'SR1', 'R', 'R', 'yea'), ('s-999-1-4', 'SR2', 'R', 'R', 'yea'), ('s-999-1-4', 'SNW', 'R', 'R', 'yea')
) x (vote_id, who, party, caucus, pos);

-- The first refresh of views that were never filled can't be concurrent; the function does plain ones.
refresh materialized view member_similarity with no data;
refresh materialized view party_defections with no data;
refresh materialized view member_missed_votes with no data;
refresh materialized view member_unity with no data;
refresh materialized view vote_party_sides with no data;
do $$
declare
  got text;
begin
  select string_agg(view_name || ':' || refreshed_concurrently, ', ') into got from refresh_party_stats();
  if got is distinct from 'vote_party_sides:false, member_unity:false, party_defections:false, member_missed_votes:false, member_similarity:false' then
    raise exception 'first refresh: %', got;
  end if;
  select string_agg(view_name || ':' || refreshed_concurrently, ', ') into got from refresh_party_stats();
  if got is distinct from 'vote_party_sides:true, member_unity:true, party_defections:true, member_missed_votes:true, member_similarity:true' then
    raise exception 'second refresh: %', got;
  end if;
end $$;

do $$
declare
  got text;
begin
  -- Each roll call's sides; the quarantined vote and the Speaker election are left out.
  select string_agg(vote_id || '=' || alignment || '/' || coalesce(d_side::text, '-') || '/' || coalesce(r_side::text, '-'), ', ' order by vote_id)
    into got from vote_party_sides where congress = 999;
  if got is distinct from 'h-999-1-1=party_unity/nay/yea, h-999-1-2=bipartisan/yea/yea, h-999-1-3=neither/-/yea, '
      'h-999-1-4=party_unity/yea/nay, h-999-1-5=party_unity/nay/yea, s-999-1-1=party_unity/nay/yea, s-999-1-2=bipartisan/yea/yea, '
      's-999-1-3=bipartisan/yea/yea, s-999-1-4=bipartisan/yea/yea' then
    raise exception 'vote_party_sides: %', got;
  end if;
  select d_yea || '-' || d_nay || ' ' || r_yea || '-' || r_nay || ' other ' || other_yea || '-' || other_nay into got
    from vote_party_sides where vote_id = 'h-999-1-1';
  if got is distinct from '1-5 5-1 other 1-0' then raise exception 'h-999-1-1 counts: %', got; end if;
  if not (select nomination from vote_party_sides where vote_id = 's-999-1-1') then raise exception 'nomination not flagged'; end if;

  -- Unity: with/against/present/not voting on party unity votes, per caucus and nomination flag.
  select string_agg(bioguide_id || ':' || caucus || ':' || nomination || '=' || with_party || '/' || against_party || '/' || present || '/' || not_voting
      || case when independent then '*' else '' end, ', ' order by bioguide_id, caucus, nomination)
    into got from member_unity where congress = 999;
  if got is distinct from 'T000D01:D:false=3/0/0/0, T000D02:D:false=3/0/0/0, T000D03:D:false=3/0/0/0, T000D04:D:false=1/1/0/1, '
      'T000DEL:D:false=0/0/0/1, T000DI1:D:false=3/0/0/0*, T000DL2:D:false=1/0/0/0, T000NEW:R:false=2/0/0/0, T000PTS:R:false=0/0/0/1, '
      'T000R01:R:false=3/0/0/0, T000R02:R:false=3/0/0/0, '
      'T000R03:R:false=3/0/0/0, T000R04:R:false=2/1/0/0, T000RI1:R:false=2/0/1/0*, T000SD1:D:true=1/0/0/0, T000SD2:D:true=0/1/0/0, '
      'T000SI1:D:true=1/0/0/0*, T000SPK:R:false=2/0/0/0, T000SR1:R:true=1/0/0/0, T000SR2:R:true=1/0/0/0, '
      'T000SW1:D:false=2/0/0/0, T000SW1:R:false=0/1/0/0' then
    raise exception 'member_unity: %', got;
  end if;

  -- Against the party.
  select string_agg(vote_id || ':' || bioguide_id || ':' || position || '/' || party_side, ', ' order by vote_id, bioguide_id)
    into got from party_defections where congress = 999;
  if got is distinct from 'h-999-1-1:T000D04:yea/nay, h-999-1-1:T000R04:nay/yea, h-999-1-5:T000SW1:nay/yea, s-999-1-1:T000SD2:yea/nay' then
    raise exception 'party_defections: %', got;
  end if;

  -- Missed votes: the Speaker is listed only when voting; the delegates on some roll calls, whether
  -- or not they have missed one (DL2 hasn't); the part-time Speaker on the roll calls that list them;
  -- the new member from their first roll call on.
  select string_agg(bioguide_id || '=' || not_voting || '/' || roll_calls || '/' || span_roll_calls || ':' || coverage, ', ' order by bioguide_id)
    into got from member_missed_votes where congress = 999 and chamber = 'house';
  if got is distinct from 'T000D01=0/5/5:every_roll_call, T000D02=0/5/5:every_roll_call, T000D03=0/5/5:every_roll_call, '
      'T000D04=1/5/5:every_roll_call, T000DEL=1/2/3:some_roll_calls, T000DI1=0/5/5:every_roll_call, T000DL2=0/2/3:some_roll_calls, '
      'T000IND=1/5/5:every_roll_call, T000NEW=0/2/2:every_roll_call, T000PTS=1/2/3:some_roll_calls, T000R01=0/5/5:every_roll_call, T000R02=0/5/5:every_roll_call, T000R03=1/5/5:every_roll_call, '
      'T000R04=0/5/5:every_roll_call, T000RI1=0/5/5:every_roll_call, T000SPK=0/2/5:only_when_voting, T000SW1=1/5/5:every_roll_call' then
    raise exception 'member_missed_votes: %', got;
  end if;
  select nomination_roll_calls || '/' || nomination_not_voting || '/' || roll_calls || '/' || not_voting into got
    from member_missed_votes where congress = 999 and bioguide_id = 'T000SI1';
  if got is distinct from '1/0/4/1' then raise exception 'SI1 missed: %', got; end if;
  -- Sworn in between two roll calls taken in the same minute: listed on every roll call since.
  select not_voting || '/' || roll_calls || '/' || span_roll_calls || ':' || coverage into got
    from member_missed_votes where congress = 999 and bioguide_id = 'T000SNW';
  if got is distinct from '0/1/1:every_roll_call' then raise exception 'SNW missed: %', got; end if;
  select string_agg(bioguide_id, ', ' order by bioguide_id) into got from member_missed_votes where congress = 999 and delegate_seat;
  if got is distinct from 'T000DEL, T000DL2' then raise exception 'delegate seats: %', got; end if;

  -- Summaries.
  select string_agg(chamber || ':' || nomination || '=' || roll_calls || '/' || party_unity_votes || '/' || bipartisan_votes || '/' || neither_votes, ', ' order by chamber, nomination)
    into got from party_vote_summary where congress = 999;
  if got is distinct from 'house:false=5/3/1/1, senate:false=3/0/3/0, senate:true=1/1/0/0' then raise exception 'party_vote_summary: %', got; end if;
  select string_agg(chamber || ':' || caucus || ':' || nomination || '=' || members || '/' || with_party || '/' || against_party || '/' || present || '/' || not_voting, ', ' order by chamber, caucus, nomination)
    into got from party_unity_totals where congress = 999;
  if got is distinct from 'house:D:false=8/16/1/0/2, house:R:false=9/17/2/1/1, senate:D:true=3/2/1/0/0, senate:R:true=2/2/0/0/0' then
    raise exception 'party_unity_totals: %', got;
  end if;
end $$;

-- Size: a synthetic Congress shaped like the 119th: 700 House roll calls with 441 members listed,
-- 950 Senate roll calls (half of them nominations) with 100, a third of them bipartisan, a member
-- breaking with the party on 1 in 30 positions on the rest (about 9,000 in all, as in the 119th) and
-- missing 1 in 40.
insert into members (bioguide_id, first_name, last_name, full_name)
select 'Z' || lpad(g::text, 6, '0'), 'Z', 'Z', 'Z' from generate_series(1, 541) g;

insert into votes (id, chamber, congress, session, roll_number, voted_at, question, result, nomination_ref, official_totals, status, kind, source_url)
select case when g <= 700 then 'h-998-1-' || g else 's-998-1-' || (g - 700) end,
  case when g <= 700 then 'house' else 'senate' end::chamber, 998, 1, case when g <= 700 then g else g - 700 end,
  timestamptz '2029-01-06 15:00+00' + g * interval '7 hours', 'On Passage', 'Passed',
  case when g > 700 and g % 2 = 0 then 'PN' || g end, '{}', 'published', 'roll_call', 'https://example.test/' || g
from generate_series(1, 1650) g;

insert into member_votes (vote_id, bioguide_id, position, raw_position, party_at_vote, caucus_at_vote, state_at_vote)
select v.id, 'Z' || lpad(m::text, 6, '0'), pos, pos::text, party, party, 'XX'
from (select id, roll_number, chamber from votes where congress = 998) v
cross join lateral generate_series(case when v.chamber = 'house' then 1 else 442 end, case when v.chamber = 'house' then 441 else 541 end) m
cross join lateral (select case when m % 2 = 0 then 'D' else 'R' end as party) p
cross join lateral (select case
  when (m + v.roll_number) % 40 = 0 then 'not_voting'
  when v.roll_number % 3 = 0 then 'yea'
  when (m * 7 + v.roll_number) % 30 = 0 then case when party = 'D' then 'yea' else 'nay' end
  else case when party = 'D' then 'nay' else 'yea' end
end::vote_position as pos) x;

do $$
declare
  r record;
  total bigint := 0;
  similarity bigint := 0;
begin
  for r in select * from refresh_party_stats() loop
    raise notice '%: % rows (all test rows), % kB with indexes', r.view_name, r.view_rows, pg_total_relation_size(r.view_name::regclass) / 1024;
    if r.view_name = 'member_similarity' then
      similarity := pg_total_relation_size(r.view_name::regclass);
    else
      total := total + pg_total_relation_size(r.view_name::regclass);
    end if;
  end loop;
  raise notice 'synthetic Congress: % kB for the four party statistics views, % kB for member_similarity', total / 1024, similarity / 1024;
  if total > 4 * 1024 * 1024 then raise exception 'party statistics are % bytes for one synthetic Congress', total; end if;
  -- 20 rows a member at most (20261219050000_member_similarity.sql): about 1.5 MB for the 119th.
  if similarity > 2 * 1024 * 1024 then raise exception 'member_similarity is % bytes for one synthetic Congress', similarity; end if;
end $$;

rollback;

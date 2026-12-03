-- Asserts the vote tags after migrations (run by CI's migrations job): visitors can read the view
-- and the settings and change neither, and roll calls built to fit each definition get the tags
-- the definitions say, including after the margins change. Each check raises an exception on
-- failure; everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

-- Privileges: select only.
do $$
declare
  r text;
  v text;
  p text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    foreach v in array array['vote_tags', 'vote_tag_settings'] loop
      if not has_table_privilege(r, v, 'select') then raise exception '% cannot read %', r, v; end if;
      foreach p in array array['insert', 'update', 'delete', 'truncate', 'references', 'trigger'] loop
        if has_table_privilege(r, v, p) then raise exception '% has % on %', r, p, v; end if;
      end loop;
    end loop;
  end loop;
  if not exists (select 1 from pg_class where relname = 'vote_tags' and 'security_invoker=true' = any(reloptions)) then
    raise exception 'vote_tags should be security_invoker';
  end if;
  if (select count(*) from vote_tag_settings) <> 1 then raise exception 'vote_tag_settings should hold one row'; end if;
  begin
    insert into vote_tag_settings (id) values (2);
    raise exception 'a second settings row was accepted';
  exception when check_violation then null;
  end;
end $$;

-- Members: 300 Republicans (TR001-TR300), 300 Democrats (TD001-TD300), one independent with no caucus.
insert into members (bioguide_id, first_name, last_name, full_name)
select id, id, id, id from (
  select 'TR' || lpad(g::text, 3, '0') id from generate_series(1, 300) g
  union all select 'TD' || lpad(g::text, 3, '0') from generate_series(1, 300) g
  union all select 'TIND001'
) m;

-- Adds a roll call in Congress 998 with the given counts. Republicans and Democrats are numbered
-- from 1 in each position, so no member is listed twice on a vote.
create function pg_temp.add_vote(
  p_id text, p_majority text, p_result text,
  r_yea int, r_nay int, d_yea int, d_nay int,
  p_nv_r int default 0, p_tie jsonb default null, p_nom text default null, p_nv_d int default 0
) returns void language plpgsql as $$
declare
  v_chamber chamber := case when p_id like 'h-%' then 'house'::chamber else 'senate'::chamber end;
begin
  insert into votes (id, chamber, congress, session, roll_number, voted_at, question, result, majority_required,
                     nomination_ref, tie_breaker, official_totals, status, source_url)
  values (p_id, v_chamber, 998, 1, split_part(p_id, '-', 4)::int,
          timestamptz '2029-02-01 15:00+00' + split_part(p_id, '-', 4)::int * interval '1 hour',
          'On Passage', p_result, p_majority, p_nom, p_tie, '{}'::jsonb, 'published', 'https://example.test/' || p_id);
  insert into member_votes (vote_id, bioguide_id, position, raw_position, party_at_vote, caucus_at_vote, state_at_vote)
  select p_id, 'TR' || lpad(g::text, 3, '0'),
         (case when g <= r_yea then 'yea' when g <= r_yea + r_nay then 'nay' else 'not_voting' end)::vote_position,
         'x', 'R', 'R', 'XX'
  from generate_series(1, r_yea + r_nay + p_nv_r) g
  union all
  select p_id, 'TD' || lpad(g::text, 3, '0'),
         (case when g <= d_yea then 'yea' when g <= d_yea + d_nay then 'nay' else 'not_voting' end)::vote_position,
         'x', 'D', 'D', 'XX'
  from generate_series(1, d_yea + d_nay + p_nv_d) g;
end $$;

-- House. Republicans are the majority on each roll call by members listed (not-voting Republicans
-- pad the count where the yeas and nays alone would make it the Democrats).
-- 1: 220-212 party-line: 4 switches flip it, nobody crossed. Not close; party-line.
select pg_temp.add_vote('h-998-1-1', null, 'Passed', 220, 0, 0, 212);
-- 2: 216-214, 6 Republicans and 8 Democrats crossing: 1 switch flips it, 14 crossed. Close.
select pg_temp.add_vote('h-998-1-2', null, 'Passed', 208, 6, 8, 208, 10);
-- 3: suspension (2/3), 300-150 (exactly two-thirds) passes; 1 switch fails it; 120 crossed. Close.
select pg_temp.add_vote('h-998-1-3', '2/3', 'Passed', 200, 20, 100, 130, 20);
-- 4: 2/3, 280-150 fails; ceil((300-280)/3) = 7 switches pass it; 100 crossed. Close, and the
--    majority party's side (yea) lost.
select pg_temp.add_vote('h-998-1-4', '2/3', 'Failed', 190, 10, 90, 140, 40);
-- 5: 420-10: bipartisan and lopsided, 205 switches. Not close.
select pg_temp.add_vote('h-998-1-5', null, 'Passed', 215, 5, 205, 5);
-- 6: majority party lost: Republicans' side (yea) lost 200-230; 16 switches flip it. Not close.
select pg_temp.add_vote('h-998-1-6', null, 'Failed', 195, 10, 5, 220, 30);
-- 8: a 3/5 vote in the House counts three-fifths of those voting: 261-170 needs 259 of 431, so 3
--    switches fail it (of everyone listed, 271 of 451, it would have failed). 81 crossed. Close.
select pg_temp.add_vote('h-998-1-8', '3/5', 'Passed', 200, 20, 61, 150, 20);
-- 9: 220-214, only 2 Republicans crossing: 3 switches flip it, but only 2 crossed. Not close.
select pg_temp.add_vote('h-998-1-9', null, 'Passed', 220, 2, 0, 212);
-- 10: a result in words the view doesn't list ("Concurred in"): the majority rule decides. 215-205,
--     5 switches, 5 Democrats crossed. Close.
select pg_temp.add_vote('h-998-1-10', null, 'Concurred in', 210, 0, 5, 205, 20);
-- 7: a quorum call: no yea or nay votes, no tags.
insert into votes (id, chamber, congress, session, roll_number, voted_at, question, result, official_totals, status, source_url)
values ('h-998-1-7', 'house', 998, 1, 7, '2029-02-02 15:00+00', 'Call of the House', 'Passed', '{}'::jsonb, 'published', 'https://example.test/h-998-1-7');
insert into member_votes (vote_id, bioguide_id, position, raw_position, party_at_vote, caucus_at_vote, state_at_vote)
values ('h-998-1-7', 'TR001', 'present', 'Present', 'R', 'R', 'XX'), ('h-998-1-7', 'TD001', 'present', 'Present', 'D', 'D', 'XX');

-- Senate (53 Republicans, 47 Democrats listed).
-- 1: cloture (3/5), 61-39 with 8 Democrats crossing: 2 switches defeat it. Close.
select pg_temp.add_vote('s-998-1-1', '3/5', 'Cloture Motion Agreed to', 53, 0, 8, 39);
-- 2: VP tie-breaker, 50-50, 3 Republicans crossed: 1 switch. Close; tie-breaker.
select pg_temp.add_vote('s-998-1-2', '1/2', 'Nomination Confirmed', 50, 3, 0, 47, 0, '{"vote": "Yea", "by_whom": "Vice President of the United States"}', 'PN1');
-- 3: 53-47 party-line: 3 switches, but nobody crossed. Not close; party-line.
select pg_temp.add_vote('s-998-1-3', '1/2', 'Bill Passed', 53, 0, 0, 47);
-- 4: the result disagrees with the stated majority (3/5 agreed to 51-48): switches unknown, not close.
select pg_temp.add_vote('s-998-1-4', '3/5', 'Motion Agreed to', 51, 2, 0, 46);
-- 5: a 3/5 vote with 99 senators listed (a vacancy): 60 still needed (ceil 59.4); 58-41 fails by 2
--    switches, with 10 crossing. Close, and the majority party's side lost.
select pg_temp.add_vote('s-998-1-5', '3/5', 'Cloture Motion Rejected', 50, 2, 8, 39);
-- 6: a veto override (2/3) that failed, "Veto Sustained": 63-37, 4 switches short, 10 Democrats
--    crossed. Not close (4 > 3); the majority party's side (yea) lost.
select pg_temp.add_vote('s-998-1-6', '2/3', 'Veto Sustained', 53, 0, 10, 37);
-- 7: "Amendment Not Agreed to", 50-50 with no tie-breaker: 1 switch, 3 Republicans crossed. Close.
select pg_temp.add_vote('s-998-1-7', '1/2', 'Amendment Not Agreed to', 3, 50, 47, 0);
-- 8: an impeachment trial (2/3), "Not Guilty" 47-53 on party lines: 20 switches. Party-line.
select pg_temp.add_vote('s-998-1-8', '2/3', 'Not Guilty', 0, 53, 47, 0);
-- 9: cloture failing 58-1 with 41 absent: 60 needed, but only 1 senator voted nay, so no number of
--    switches flips it (unknown). Bipartisan, lopsided, and the majority party's side lost.
select pg_temp.add_vote('s-998-1-9', '3/5', 'Cloture Motion Rejected', 50, 1, 8, 0, 2, null, null, 39);

refresh materialized view party_defections with no data;
refresh materialized view member_missed_votes with no data;
refresh materialized view member_unity with no data;
refresh materialized view vote_party_sides with no data;
select count(*) from refresh_party_stats();

do $$
declare
  got text;
  want text;
begin
  select string_agg(format('%s %s/%s %s %s%s%s%s%s%s', vote_id, coalesce(switch_to_flip::text, '-'), crossovers,
           coalesce(passed::text, '-'),
           case when close then 'C' else '.' end, case when party_line then 'P' else '.' end,
           case when bipartisan then 'B' else '.' end, case when lopsided then 'L' else '.' end,
           case when majority_lost then 'M' else '.' end, case when tie_breaker then 'T' else '.' end), ', ' order by vote_id)
    into got from vote_tags where congress = 998;
  want := 'h-998-1-1 4/0 true .P...., h-998-1-10 5/5 true C....., h-998-1-2 1/14 true C....., '
       || 'h-998-1-3 1/120 true C....., h-998-1-4 7/100 false C...M., h-998-1-5 205/10 true ..BL.., '
       || 'h-998-1-6 16/15 false ....M., h-998-1-7 -/0 - ......, h-998-1-8 3/81 true C....., '
       || 'h-998-1-9 3/2 true ......, s-998-1-1 2/8 true C....., s-998-1-2 1/3 true C....T, '
       || 's-998-1-3 3/0 true .P...., s-998-1-4 -/2 true ......, s-998-1-5 2/10 false C...M., '
       || 's-998-1-6 4/10 false ....M., s-998-1-7 1/3 false C....., s-998-1-8 20/0 false .P...., '
       || 's-998-1-9 -/1 false ..BLM.';
  if got is distinct from want then raise exception E'vote tags\n got: %\nwant: %', got, want; end if;

  -- Tighter margins drop h-4 (7 switches), s-1 and s-5 (2 each); the change shows at once, and the
  -- settings row records when it changed.
  update vote_tag_settings set close_max_switch_house = 5, close_max_switch_senate = 1, updated_at = '2000-01-01' where id = 1;
  if (select updated_at from vote_tag_settings) < now() then raise exception 'updated_at should be set on update'; end if;
  select string_agg(vote_id, ', ' order by vote_id) into got from vote_tags where congress = 998 and close;
  want := 'h-998-1-10, h-998-1-2, h-998-1-3, h-998-1-8, s-998-1-2, s-998-1-7';
  if got is distinct from want then raise exception 'close after tightening: got %, want %', got, want; end if;

  update vote_tag_settings set lopsided_share = 0.6 where id = 1;
  select string_agg(vote_id, ', ' order by vote_id) into got from vote_tags where congress = 998 and lopsided;
  want := 'h-998-1-3, h-998-1-4, h-998-1-5, h-998-1-8, s-998-1-1, s-998-1-6, s-998-1-9';
  if got is distinct from want then raise exception 'lopsided at 60%%: got %, want %', got, want; end if;
end $$;

-- Visitors see the same rows.
set local role anon;
do $$
begin
  if (select count(*) from vote_tags where congress = 998) <> 19 then raise exception 'anon should see 19 tagged roll calls'; end if;
end $$;
reset role;

rollback;

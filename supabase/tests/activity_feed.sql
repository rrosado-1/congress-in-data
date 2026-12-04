-- Asserts the activity feed after migrations (run by CI's migrations job): visitors can read the view
-- and nothing else, the refresh fills a view that was never filled and is concurrent after that, the
-- rows hold what the plan describes, and a synthetic Congress stays under 2 MB.
-- Headline wording is tested case by case in packages/sync/test/feed-sql.test.ts.
-- Each check raises an exception on failure; everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

-- Privileges: select on the view, nothing else; the functions are the sync's alone.
do $$
declare
  r text;
  p text;
  f text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if not has_table_privilege(r, 'activity_feed', 'select') then raise exception '% cannot read activity_feed', r; end if;
    foreach p in array array['insert', 'update', 'delete', 'truncate', 'references', 'trigger'] loop
      if has_table_privilege(r, 'activity_feed', p) then raise exception '% has % on activity_feed', r, p; end if;
    end loop;
    -- Postgres 17's MAINTAIN privilege allows REFRESH; Supabase's default grants would include it.
    if current_setting('server_version_num')::int >= 170000 then
      execute format('select has_table_privilege(%L, %L, %L)', r, 'activity_feed', 'MAINTAIN') into p;
      if p::boolean then raise exception '% has MAINTAIN on activity_feed', r; end if;
    end if;
    foreach f in array array[
      'refresh_activity_feed()', 'activity_feed_bill_label(text)', 'activity_feed_vote_passed(text)',
      'activity_feed_counts_stage(text)', 'activity_feed_stage_chamber(text, text, text, smallint, text[])',
      'activity_feed_stage_headline(text, text, text, chamber, text)', 'activity_feed_count_headline(chamber, int)',
      'activity_feed_vote_headline(chamber, text, text, text, text, boolean, int, int, int, boolean, text)',
      'activity_feed_bill_name(text)'
    ] loop
      if has_function_privilege(r, f, 'execute') then raise exception '% can execute %', r, f; end if;
    end loop;
  end loop;
  if (select not prosecdef from pg_proc where oid = 'refresh_activity_feed()'::regprocedure) then
    raise exception 'refresh_activity_feed should be security definer';
  end if;
  if not exists (select 1 from pg_proc where oid = 'refresh_activity_feed()'::regprocedure and 'search_path=public, pg_temp' = any(proconfig)) then
    raise exception 'refresh_activity_feed should fix its search_path';
  end if;
  if not exists (select 1 from pg_indexes where tablename = 'activity_feed' and indexname = 'activity_feed_id_idx' and indexdef like 'CREATE UNIQUE INDEX%') then
    raise exception 'activity_feed needs a unique index for concurrent refreshes';
  end if;
end $$;

-- Votes and bills on two days.
insert into votes (id, chamber, congress, session, roll_number, voted_at, question, title, result, bill_id, nomination_ref, official_totals, status, kind, source_url) values
  ('h-999-1-10', 'house', 999, 1, 10, '2031-03-05 04:30+00', 'On Passage', 'Test Act', 'Passed', '999-hr-1', null,
   '{"yea": 220, "nay": 211, "present": 0, "not_voting": 2}', 'published', 'roll_call', 'https://example.test/h10'),
  ('s-999-1-20', 'senate', 999, 1, 20, '2031-03-05 18:00+00', 'On the Cloture Motion', 'Test Act', 'Cloture Motion Rejected', '999-hr-1', null,
   '{"yea": 47, "nay": 51, "present": 0, "not_voting": 2}', 'published', 'roll_call', 'https://example.test/s20'),
  ('s-999-1-21', 'senate', 999, 1, 21, '2031-03-05 19:00+00', 'On the Nomination', 'A nominee', 'Nomination Confirmed', null, 'PN99',
   '{"yea": 52, "nay": 47, "present": 0, "not_voting": 1}', 'published', 'roll_call', 'https://example.test/s21'),
  ('h-999-1-11', 'house', 999, 1, 11, '2031-03-05 15:00+00', 'On Passage', 'Held back', 'Passed', '999-hr-2', null,
   '{"yea": 1, "nay": 0, "present": 0, "not_voting": 0}', 'quarantined', 'roll_call', 'https://example.test/h11');

insert into bills (id, congress, bill_type, number, title, introduced_date, origin_chamber, status_stage, status_date, status_detail, status_seq) values
  ('999-hr-1', 999, 'hr', 1, 'Test Act', '2031-03-02', 'house', 'passed_one_chamber', '2031-03-04', 'PASS_OVER:HOUSE', 2),
  ('999-hr-2', 999, 'hr', 2, 'Referred Act', '2031-03-02', 'house', 'referred', '2031-03-02', 'REFERRED', 1),
  ('999-s-3', 999, 's', 3, 'Reported Act', '2031-03-03', null, 'reported', '2031-03-05', 'REPORTED', 2),
  ('999-hres-4', 999, 'hres', 4, 'A resolution', '2031-03-02', 'house', 'introduced', '2031-03-02', 'INTRODUCED', 0);

insert into bill_actions (bill_id, seq, action_date, source_system, text, vote_ids, committee_codes) values
  ('999-hr-1', 0, '2031-03-02', 2, 'Introduced in House', null, null),
  ('999-hr-1', 1, '2031-03-02', 2, 'Referred to the House Committee on the Judiciary.', null, '{hsju00}'),
  ('999-hr-1', 2, '2031-03-04', 2, 'On passage Passed by recorded vote: 220 - 211 (Roll no. 10).', '{h-999-1-10}', null),
  ('999-hr-2', 0, '2031-03-02', 2, 'Introduced in House', null, null),
  ('999-hr-2', 1, '2031-03-02', 2, 'Referred to the House Committee on the Judiciary.', null, '{hsju00}'),
  ('999-s-3', 0, '2031-03-03', 0, 'Introduced in Senate', null, null),
  ('999-s-3', 1, '2031-03-03', 0, 'Read twice and referred to the Committee on Finance.', null, '{ssfi00}'),
  ('999-s-3', 2, '2031-03-05', 0, 'Committee on Finance. Reported by Senator Doe without amendment.', null, '{ssfi00}');

-- The first refresh of a view that was never filled can't be concurrent; the function does a plain one.
refresh materialized view activity_feed with no data;
do $$
declare
  c boolean;
  n bigint;
begin
  select refreshed_concurrently, feed_rows into c, n from refresh_activity_feed();
  if c then raise exception 'the first refresh should not be concurrent'; end if;
  select refreshed_concurrently into c from refresh_activity_feed();
  if not c then raise exception 'the second refresh should be concurrent'; end if;
  if (select count(*) from activity_feed) <> n then raise exception 'row count changed between refreshes'; end if;
end $$;

do $$
declare
  got text;
begin
  -- Roll calls: published only, on their Eastern day, headline with the official totals.
  if exists (select 1 from activity_feed where id = 'vote:h-999-1-11') then raise exception 'a quarantined vote is in the feed'; end if;
  select headline || ' @ ' || occurred_on into got from activity_feed where id = 'vote:h-999-1-10';
  if got is distinct from 'House passes Test Act, 220–211 @ 2031-03-04' then raise exception 'h-999-1-10: %', got; end if;
  select headline into got from activity_feed where id = 'vote:s-999-1-20';
  if got is distinct from 'Senate rejects cloture on Test Act, 47–51' then raise exception 's-999-1-20: %', got; end if;
  if not (select nomination from activity_feed where id = 'vote:s-999-1-21') then raise exception 'nomination not flagged'; end if;

  -- Bill stages: reported and later only; the roll call that set it.
  select headline || ' @ ' || occurred_on || ' / ' || chamber || ' / ' || vote_id into got from activity_feed where id = 'stage:999-hr-1';
  if got is distinct from 'Test Act passed the House @ 2031-03-04 / house / h-999-1-10' then raise exception 'stage:999-hr-1: %', got; end if;
  select headline || ' / ' || chamber into got from activity_feed where id = 'stage:999-s-3';
  if got is distinct from 'Reported Act reported by a Senate committee / senate' then raise exception 'stage:999-s-3: %', got; end if;
  if exists (select 1 from activity_feed where id in ('stage:999-hr-2', 'stage:999-hres-4')) then
    raise exception 'introduced and referred bills are in the feed';
  end if;

  -- Daily counts of new bills, per chamber (a bill with no origin chamber goes by its type).
  select string_agg(id || '=' || bill_count, ', ' order by id) into got from activity_feed where kind = 'bills_introduced' and congress = 999;
  if got is distinct from 'introduced:999:house:2031-03-02=3, introduced:999:senate:2031-03-03=1' then raise exception 'daily counts: %', got; end if;
end $$;

-- Size: a synthetic Congress a little busier than the 119th: 2,000 roll calls, and 18,000 bills of
-- which 2,500 got past committee, introduced on 300 days in each chamber. Half the titles are a 50-character
-- name, which the headline and bill_name repeat (real names average 36); the rest are 120-character
-- descriptions, which aren't names.
insert into votes (id, chamber, congress, session, roll_number, voted_at, question, title, result, bill_id, official_totals, status, kind, source_url)
select 'h-998-1-' || g, 'house', 998, 1, g, timestamptz '2029-01-06 15:00+00' + g * interval '8 hours',
  'On Motion to Suspend the Rules and Pass, as Amended',
  case when g % 2 = 0 then rpad('Synthetic Vote ' || g, 46, 'x') || ' Act' else repeat('t', 120) end, 'Passed', '998-hr-' || g,
  '{"yea": 300, "nay": 120, "present": 1, "not_voting": 10}', 'published', 'roll_call', 'https://example.test/' || g
from generate_series(1, 2000) g;

insert into bills (id, congress, bill_type, number, title, introduced_date, origin_chamber, status_stage, status_date, status_detail)
select '998-' || t || '-' || g, 998, t, g,
  case when g % 2 = 0 then rpad('Synthetic Bill ' || g, 46, 'x') || ' Act' else repeat('b', 120) end, date '2029-01-06' + (g % 300) * 2, case when t = 'hr' then 'house' else 'senate' end::chamber,
  case when g % 36 < 5 then 'reported' else 'referred' end, date '2029-01-06' + (g % 700) + 30,
  case when g % 36 < 5 then 'REPORTED' else 'REFERRED' end
from generate_series(1, 9000) g, unnest(array['hr', 's']) t;

refresh materialized view activity_feed;
do $$
declare
  rows_998 bigint := (select count(*) from activity_feed where congress = 998);
  bytes bigint := pg_total_relation_size('activity_feed');
begin
  raise notice 'synthetic Congress: % feed rows, % kB with indexes (all test rows included)', rows_998, bytes / 1024;
  if bytes > 2 * 1024 * 1024 then raise exception 'activity_feed is % bytes for one synthetic Congress', bytes; end if;
end $$;

rollback;

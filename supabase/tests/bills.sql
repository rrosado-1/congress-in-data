-- Asserts the bill tables and the vote-to-bill link after migrations (run by CI's migrations job):
-- visitors read bills and can't write, actions keep one row per step, source system and committee, the link
-- reconciles as the plan describes, and a killed bill backfill is resumed.
-- Each check raises an exception on failure; everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

-- Privileges: select only on the bill tables; the reconcile function is the sync's alone.
do $$
declare
  r text;
  t text;
  p text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    foreach t in array array['bills', 'bill_actions', 'bill_cosponsors', 'bill_committees'] loop
      if not has_table_privilege(r, t, 'select') then raise exception '% cannot read %', r, t; end if;
      foreach p in array array['insert', 'update', 'delete', 'truncate', 'references', 'trigger'] loop
        if has_table_privilege(r, t, p) then raise exception '% has % on %', r, p, t; end if;
      end loop;
      if (select not relrowsecurity from pg_class where oid = ('public.' || t)::regclass) then
        raise exception 'row-level security is off on %', t;
      end if;
    end loop;
    if has_function_privilege(r, 'reconcile_vote_bills()', 'execute') then raise exception '% can execute reconcile_vote_bills', r; end if;
    if has_function_privilege(r, 'backfill_pending(bigint)', 'execute') then raise exception '% can execute backfill_pending', r; end if;
  end loop;
end $$;

-- A bill, its sponsor and actions.
insert into members (bioguide_id, first_name, last_name, full_name) values ('Z000001', 'Ada', 'Zed', 'Ada Zed');
insert into bills (id, congress, bill_type, number, sponsor_id, origin_chamber, api_update_date)
  values ('999-hr-1', 999, 'hr', 1, 'Z000001', 'house', now()),
         ('999-hres-5', 999, 'hres', 5, 'Z000001', 'house', now()),
         ('999-s-7', 999, 's', 7, null, 'senate', now());

do $$
begin
  if (select is_stub from members where bioguide_id = 'Z000001') then raise exception 'members.is_stub should default to false'; end if;
  if (select laws from bills where id = '999-hr-1') <> '{}' then raise exception 'laws should default to an empty list'; end if;
  begin
    update bills set status_stage = 'tabled' where id = '999-hr-1';
    raise exception 'status_stage accepted an unknown stage';
  exception when check_violation then null;
  end;
  update bills set status_stage = 'became_law', status_date = '2026-01-02', status_detail = 'ENACTED:SIGNED',
    status_seq = 3, status_unmapped = array['Measure transmogrified.'] where id = '999-hr-1';
  if (select status_seq from bills where id = '999-hres-5') is not null or (select status_unmapped from bills where id = '999-hres-5') is not null then
    raise exception 'status_seq and status_unmapped should start empty';
  end if;
  begin
    update bills set status_seq = -1 where id = '999-hr-1';
    raise exception 'status_seq accepted a negative seq';
  exception when check_violation then null;
  end;
  begin
    update bills set status_unmapped = '{}' where id = '999-hr-1';
    raise exception 'status_unmapped accepted an empty list (null means none)';
  exception when check_violation then null;
  end;
  begin
    update bills set cosponsor_count = -1 where id = '999-hr-1';
    raise exception 'cosponsor_count accepted a negative count';
  exception when check_violation then null;
  end;
end $$;

-- The same step from two source systems is two rows; the same step twice from one system isn't.
insert into bill_actions (bill_id, seq, action_date, source_system, action_code, text) values
  ('999-hr-1', 0, '2025-01-03', 9, '1000', 'Introduced in House'),
  ('999-hr-1', 1, '2025-01-03', 2, 'Intro-H', 'Introduced in House');
do $$
begin
  if (select octet_length(text_hash) from bill_actions where bill_id = '999-hr-1' and seq = 0) <> 16 then
    raise exception 'text_hash should be a 16-byte digest';
  end if;
  begin
    insert into bill_actions (bill_id, seq, action_date, source_system, action_code, text)
      values ('999-hr-1', 2, '2025-01-03', 2, 'Intro-H', 'Introduced in House');
    raise exception 'a duplicate action from the same source system was accepted';
  exception when unique_violation then null;
  end;
  -- null action codes count as equal too (nulls not distinct).
  insert into bill_actions (bill_id, seq, action_date, source_system, text) values ('999-hr-1', 3, '2025-01-04', 0, 'Read twice.');
  begin
    insert into bill_actions (bill_id, seq, action_date, source_system, text) values ('999-hr-1', 4, '2025-01-04', 0, 'Read twice.');
    raise exception 'a duplicate action with no code was accepted';
  exception when unique_violation then null;
  end;
  -- The same words from two committees on one day are two steps; from one committee twice, one.
  insert into bill_actions (bill_id, seq, action_date, source_system, action_code, text, committee_codes) values
    ('999-hr-1', 5, '2025-01-05', 1, 'H15001', 'Committee Consideration and Mark-up Session Held', '{hsju00}'),
    ('999-hr-1', 6, '2025-01-05', 1, 'H15001', 'Committee Consideration and Mark-up Session Held', '{hsbu00}');
  begin
    insert into bill_actions (bill_id, seq, action_date, source_system, action_code, text, committee_codes)
      values ('999-hr-1', 7, '2025-01-05', 1, 'H15001', 'Committee Consideration and Mark-up Session Held', '{hsju00}');
    raise exception 'the same committee action twice was accepted';
  exception when unique_violation then null;
  end;
end $$;

-- Linking. Votes: one each for agree, file only, actions only, disagree, a rule vote cited by the
-- rule and the bill, and a nomination nobody cites.
insert into votes (id, chamber, congress, session, roll_number, voted_at, source_url, bill_id) values
  ('h-999-1-1', 'house', 999, 1, 1, now(), 'test://1', '999-hr-1'),     -- agree
  ('h-999-1-2', 'house', 999, 1, 2, now(), 'test://2', '999-hr-1'),     -- file only
  ('h-999-1-3', 'house', 999, 1, 3, now(), 'test://3', null),           -- actions only
  ('s-999-1-4', 'senate', 999, 1, 4, now(), 'test://4', '999-hr-1'),    -- disagree (s-7 cites it)
  ('h-999-1-5', 'house', 999, 1, 5, now(), 'test://5', '999-hres-5'),   -- rule vote, cited by both
  ('s-999-1-6', 'senate', 999, 1, 6, now(), 'test://6', null);          -- nomination
insert into bill_actions (bill_id, seq, action_date, source_system, text, vote_ids) values
  ('999-hr-1', 10, '2025-02-01', 2, 'On passage Passed (Roll no. 1).', '{h-999-1-1}'),
  ('999-hr-1', 11, '2025-02-01', 9, 'Passed/agreed to in House: On passage Passed (Roll no. 1).', '{h-999-1-1}'),
  ('999-hr-1', 12, '2025-02-02', 2, 'Something citing roll 3.', '{h-999-1-3}'),
  ('999-hr-1', 13, '2025-02-03', 2, 'Rule H. Res. 5 passed House (Roll no. 5).', '{h-999-1-5}'),
  ('999-hres-5', 0, '2025-02-03', 2, 'On agreeing to the resolution Agreed to (Roll no. 5).', '{h-999-1-5}'),
  ('999-s-7', 0, '2025-02-04', 0, 'Cloture motion invoked. Record Vote Number: 4.', '{s-999-1-4,h-999-9-9}');

create temp table changed as select * from reconcile_vote_bills();

do $$
declare
  link record;
begin
  for link in
    select * from (values
      ('h-999-1-1', '999-hr-1', 'agree', '999-hr-1'),
      ('h-999-1-2', null, 'file_only', '999-hr-1'),
      ('h-999-1-3', '999-hr-1', 'actions_only', '999-hr-1'),
      ('s-999-1-4', '999-s-7', 'disagree', '999-hr-1'),
      ('h-999-1-5', '999-hres-5', 'agree', '999-hres-5'),
      ('s-999-1-6', null, null, null)
    ) as e(id, from_actions, link, linked)
  loop
    if (select row(v.bill_id_from_actions, v.bill_link, v.linked_bill_id) is distinct from row(link.from_actions, link.link, link.linked)
        from votes v where v.id = link.id) then
      raise exception '% linked as %, expected (%, %, %)', link.id,
        (select row(v.bill_id_from_actions, v.bill_link, v.linked_bill_id) from votes v where v.id = link.id),
        link.from_actions, link.link, link.linked;
    end if;
  end loop;
  if (select count(*) from changed) <> 4 then raise exception 'expected 4 changed votes, got %', (select count(*) from changed); end if;
  if exists (select 1 from changed where previous_bill_id is not null) then raise exception 'previous values should be null on the first run'; end if;
end $$;

-- A second run changes nothing; dropping the citation clears the link and reports the old bill.
do $$
begin
  if exists (select 1 from reconcile_vote_bills()) then raise exception 'a second reconcile should change nothing'; end if;
  delete from bill_actions where bill_id = '999-s-7';
  if (select count(*) from reconcile_vote_bills() where vote_id = 's-999-1-4' and bill_id is null and previous_bill_id = '999-s-7') <> 1 then
    raise exception 'dropping the citing action should clear the link and return the previous bill';
  end if;
  if (select bill_link from votes where id = 's-999-1-4') <> 'file_only' then raise exception 's-999-1-4 should now be file_only'; end if;
end $$;

-- The resume check: a bill backfill killed mid-way resumes even when the run before it succeeded.
delete from sync_runs;
do $$
begin
  insert into sync_runs (job, started_at, finished_at, status, cursor)
    values ('backfill', now() - interval '30 hours', now() - interval '29 hours', 'succeeded', '{"congress":119,"stage":"votes-done","offset":0}');
  if backfill_pending(1e12::bigint) then raise exception 'a finished vote backfill is not pending'; end if;
  -- A bill backfill started by hand, still running: nothing to resume.
  insert into sync_runs (job, started_at, status, cursor)
    values ('backfill', now() - interval '2 hours', 'running', '{"congress":119,"stage":"bills","offset":0}');
  if backfill_pending(1e12::bigint) then raise exception 'a running bill backfill is not pending'; end if;
  -- Killed: still 'running' 8 hours on, or marked failed as abandoned.
  update sync_runs set started_at = now() - interval '8 hours' where status = 'running';
  if not backfill_pending(1e12::bigint) then raise exception 'a killed bill backfill should be pending'; end if;
  update sync_runs set status = 'failed', error = 'abandoned: still marked running 7 hours after it started' where status = 'running';
  if not backfill_pending(1e12::bigint) then raise exception 'a bill backfill marked abandoned should be pending'; end if;
  -- A killed run that hadn't reached the bills: as before, looked past.
  update sync_runs set cursor = '{"congress":119,"stage":"votes-done","offset":0}' where status = 'failed';
  if backfill_pending(1e12::bigint) then raise exception 'a killed run outside the bills follows the old rule'; end if;
  -- Finished bills: nothing pending.
  insert into sync_runs (job, started_at, finished_at, status, cursor)
    values ('backfill', now() - interval '1 hour', now(), 'succeeded', '{"congress":119,"stage":"bills-done","offset":0}');
  if backfill_pending(1e12::bigint) then raise exception 'finished bills are not pending'; end if;
  -- Three abandoned runs in a row still stop the chain, bills or not.
  insert into sync_runs (job, started_at, finished_at, status, error, cursor) values
    ('backfill', now() - interval '50 minutes', now(), 'failed', 'abandoned: x', '{"stage":"bills"}'),
    ('backfill', now() - interval '40 minutes', now(), 'failed', 'abandoned: y', '{"stage":"bills"}'),
    ('backfill', now() - interval '30 minutes', now(), 'failed', 'abandoned: z', '{"stage":"bills"}');
  if backfill_pending(1e12::bigint) then raise exception 'three abandoned runs in a row stop the chain'; end if;
end $$;

rollback;
\echo 'bills: ok'

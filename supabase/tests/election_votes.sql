-- Asserts the Speaker election tables after migrations (run by CI's migrations job): visitors read
-- published elections only, can't write, and party tallies never include an election.
-- Each check raises an exception on failure; everything rolls back at the end.
\set ON_ERROR_STOP on
begin;

-- Privileges: select only, on election_votes and the tallies view.
do $$
declare
  r text;
  p text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if not has_table_privilege(r, 'election_votes', 'select') then raise exception '% cannot read election_votes', r; end if;
    if not has_table_privilege(r, 'vote_party_tallies', 'select') then raise exception '% cannot read vote_party_tallies', r; end if;
    foreach p in array array['insert', 'update', 'delete', 'truncate', 'references', 'trigger'] loop
      if has_table_privilege(r, 'election_votes', p) then raise exception '% has % on election_votes', r, p; end if;
      if has_table_privilege(r, 'vote_party_tallies', p) then raise exception '% has % on vote_party_tallies', r, p; end if;
    end loop;
    if has_any_column_privilege(r, 'election_votes', 'insert') or has_any_column_privilege(r, 'election_votes', 'update') then
      raise exception '% can write columns of election_votes', r;
    end if;
  end loop;
  if not (select relrowsecurity from pg_class where oid = 'public.election_votes'::regclass) then
    raise exception 'row-level security is off on election_votes';
  end if;
end $$;

-- votes.kind takes only the two kinds, and defaults to an ordinary roll call.
insert into members (bioguide_id, first_name, last_name, full_name) values
  ('Z000001', 'Ada', 'Zed', 'Ada Zed'), ('Z000002', 'Bo', 'Zed', 'Bo Zed'), ('Z000003', 'Cy', 'Zed', 'Cy Zed');
insert into votes (id, chamber, congress, session, roll_number, voted_at, source_url, status)
  values ('h-999-1-1', 'house', 999, 1, 1, now(), 'test://h-999-1-1', 'published');
do $$
begin
  if (select kind from votes where id = 'h-999-1-1') <> 'roll_call' then raise exception 'kind should default to roll_call'; end if;
  if (select quarantine_retries from votes where id = 'h-999-1-1') <> 0 then raise exception 'quarantine_retries should default to 0'; end if;
  begin
    update votes set kind = 'ballot' where id = 'h-999-1-1';
    raise exception 'votes.kind accepted an unknown kind';
  exception when check_violation then null;
  end;
  begin
    update votes set quarantine_retries = -1 where id = 'h-999-1-1';
    raise exception 'quarantine_retries accepted a negative count';
  exception when check_violation then null;
  end;
end $$;

-- A published election, a quarantined one, and an ordinary vote.
insert into votes (id, chamber, congress, session, roll_number, voted_at, source_url, status, kind) values
  ('h-999-1-2', 'house', 999, 1, 2, now(), 'test://h-999-1-2', 'published', 'election'),
  ('h-999-1-3', 'house', 999, 1, 3, now(), 'test://h-999-1-3', 'quarantined', 'election');
insert into election_votes (vote_id, bioguide_id, candidate, party_at_vote, caucus_at_vote, state_at_vote) values
  ('h-999-1-2', 'Z000001', 'Smith (TX)', 'R', 'R', 'TX'),
  ('h-999-1-2', 'Z000002', 'Jones', 'D', 'D', 'NY'),
  ('h-999-1-3', 'Z000001', 'Smith (TX)', 'R', 'R', 'TX');
insert into member_votes (vote_id, bioguide_id, position, raw_position, party_at_vote, caucus_at_vote, state_at_vote) values
  ('h-999-1-1', 'Z000001', 'yea', 'Yea', 'R', 'R', 'TX'),
  ('h-999-1-1', 'Z000003', 'nay', 'Nay', 'D', 'D', 'CA'),
  -- Should never exist, but if an election had member_votes rows, the tallies still leave it out.
  ('h-999-1-2', 'Z000003', 'yea', 'Yea', 'D', 'D', 'CA');

do $$
begin
  if exists (select 1 from vote_party_tallies where vote_id = 'h-999-1-2') then raise exception 'vote_party_tallies includes an election'; end if;
  if (select count(*) from vote_party_tallies where vote_id = 'h-999-1-1') <> 2 then raise exception 'vote_party_tallies lost an ordinary vote'; end if;
end $$;

-- Candidates must be named.
do $$
begin
  insert into election_votes (vote_id, bioguide_id, candidate, party_at_vote, caucus_at_vote, state_at_vote)
    values ('h-999-1-2', 'Z000003', '', 'D', 'D', 'CA');
  raise exception 'election_votes accepted an empty candidate';
exception when check_violation then null;
end $$;

-- As a visitor: published elections only, and no writes.
set local role anon;
do $$
begin
  if (select count(*) from election_votes where vote_id like 'h-999-%') <> 2 then raise exception 'anon should see the 2 choices of the published election only'; end if;
  if exists (select 1 from election_votes where vote_id = 'h-999-1-3') then raise exception 'anon can see a quarantined election'; end if;
  if (select count(*) from vote_party_tallies where vote_id like 'h-999-%') <> 2 then raise exception 'anon tallies: expected the ordinary vote''s 2 groups'; end if;
  begin
    insert into election_votes (vote_id, bioguide_id, candidate, party_at_vote, caucus_at_vote, state_at_vote)
      values ('h-999-1-2', 'Z000003', 'Smith (TX)', 'D', 'D', 'CA');
    raise exception 'anon was able to insert into election_votes';
  exception when insufficient_privilege then null;
  end;
  begin
    delete from election_votes where vote_id = 'h-999-1-2';
    raise exception 'anon was able to delete from election_votes';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- Deleting a vote takes its choices with it.
delete from votes where id = 'h-999-1-2';
do $$
begin
  if exists (select 1 from election_votes where vote_id = 'h-999-1-2') then raise exception 'election_votes rows outlived their vote'; end if;
end $$;

rollback;
\echo 'election votes: ok'

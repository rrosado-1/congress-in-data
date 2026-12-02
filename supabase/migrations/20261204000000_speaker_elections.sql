-- Phase 2, PR 4: Speaker elections, and a cap on retrying quarantined votes. Safe to re-run.

-- ---------------------------------------------------------------------------
-- Speaker elections. Members vote for a candidate by name rather than yea or nay, so their
-- choices go in election_votes, not member_votes: party statistics (vote_party_tallies, and the
-- unity and party-line figures built on member_votes) never see them. votes.kind marks them, and
-- votes.official_totals.candidates keeps the Clerk's totals by candidate.
-- ---------------------------------------------------------------------------

alter table votes add column if not exists kind text not null default 'roll_call'
  check (kind in ('roll_call', 'election'));

create table if not exists election_votes (
  vote_id        text not null references votes (id) on delete cascade,
  bioguide_id    text not null references members (bioguide_id),
  candidate      text not null check (char_length(candidate) between 1 and 200), -- as written, e.g. "Johnson (LA)", "Present"
  party_at_vote  text not null,
  caucus_at_vote text not null,             -- grouped like member_votes: independents with their caucus
  state_at_vote  char(2) not null,
  primary key (vote_id, bioguide_id)
);

-- Same access as member_votes: visitors read the choices of published votes only, and nothing else.
alter table election_votes enable row level security;
revoke all on election_votes from anon, authenticated;
grant select on election_votes to anon, authenticated;
drop policy if exists "public read published" on election_votes;
create policy "public read published" on election_votes
  for select to anon, authenticated
  using (exists (select 1 from votes v where v.id = vote_id and v.status = 'published'));

-- Party tallies leave elections out explicitly, whatever rows they might have in member_votes.
create or replace view vote_party_tallies with (security_invoker = true) as
select
  mv.vote_id,
  mv.caucus_at_vote as caucus,
  count(*) filter (where mv.position = 'yea')::int        as yea,
  count(*) filter (where mv.position = 'nay')::int        as nay,
  count(*) filter (where mv.position = 'present')::int    as present,
  count(*) filter (where mv.position = 'not_voting')::int as not_voting,
  count(*) filter (where mv.party_at_vote <> mv.caucus_at_vote)::int as independents
from member_votes mv
join votes v on v.id = mv.vote_id
where v.kind <> 'election'
group by mv.vote_id, mv.caucus_at_vote;

revoke all on vote_party_tallies from anon, authenticated;
grant select on vote_party_tallies to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Quarantined votes are retried after member refreshes; this counts the retries so one that can't
-- be published isn't fetched again forever (the sync stops at 30). A new copy of the source file
-- starts the count over. Visitors see it only on published votes (row-level security hides
-- quarantined ones), where it says nothing.
-- ---------------------------------------------------------------------------

alter table votes add column if not exists quarantine_retries smallint not null default 0
  check (quarantine_retries >= 0);

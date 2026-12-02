-- Data checks for the party statistics (supabase/migrations/20261209000000_party_stats.sql). Read
-- only; run by hand in the Supabase SQL editor (or psql) after the migration is applied, and again
-- after a big load. Not run by CI: it needs real data. Each query says what to expect. The figures
-- quoted were read from the live database on Dec 2, 2026 (1,635 published roll calls of the 119th),
-- by queries written the same way as the views, before the views existed.

-- 1. Roll calls per chamber, nomination flag and kind. Expected on Dec 2: House 694 (480 party
--    unity, 212 bipartisan, 2 neither); Senate without nominations 465 (404, 61, 0); Senate
--    nominations 476 (462, 13, 1). The total should equal the published roll calls that aren't
--    Speaker elections.
select congress, chamber, nomination, roll_calls, party_unity_votes, bipartisan_votes, neither_votes
from party_vote_summary order by congress, chamber, nomination;

select count(*) as published_roll_calls from votes where status = 'published' and kind <> 'election';

-- 2. The views agree with each other. Expect no rows: each member's against_party in member_unity
--    equals their rows in party_defections.
select u.congress, u.chamber, u.bioguide_id, u.caucus, u.nomination, u.against_party, count(d.vote_id) as defections
from member_unity u
left join party_defections d
  on d.congress = u.congress and d.chamber = u.chamber and d.bioguide_id = u.bioguide_id and d.caucus = u.caucus and d.nomination = u.nomination
group by 1, 2, 3, 4, 5, 6
having u.against_party <> count(d.vote_id);

-- 3. Votes against the party, per chamber. Expected on Dec 2: about 8,900 in all (House 6,312;
--    Senate 1,283 without nominations, 1,289 on nominations).
select congress, chamber, nomination, count(*) from party_defections group by 1, 2, 3 order by 1, 2, 3;

-- 4. Who the record doesn't list on every roll call. Expected on Dec 2: the Speaker
--    (only_when_voting, listed on 539 of the 694 House roll calls in their span) and the five
--    delegates and the Resident Commissioner (some_roll_calls, listed on 85 each). Anyone else here
--    needs a look: a vote file that left a sitting member out.
select m.congress, m.chamber, m.bioguide_id, x.full_name, m.coverage, m.roll_calls, m.span_roll_calls, m.not_voting
from member_missed_votes m join members x using (bioguide_id)
where m.coverage <> 'every_roll_call'
order by m.congress, m.chamber, m.coverage, m.bioguide_id;

-- 5. Independents counted with a party. Expected on Dec 2: King and Sanders with the Democrats in
--    the Senate, and Kiley with the Republicans in the House (recorded as an independent from
--    March 19, 2026).
select distinct congress, chamber, bioguide_id, caucus from member_unity where independent order by 1, 2, 3;

-- 6. Members with the lowest unity scores (party unity votes without nominations), as a spot check
--    against the vote pages' "broke with party" marks.
select congress, chamber, bioguide_id, caucus, with_party, against_party,
       round(100.0 * with_party / nullif(with_party + against_party, 0), 1) as unity_pct
from member_unity where not nomination
order by unity_pct nulls last limit 15;

-- 7. Size of the four views with their indexes (the plan expects under 3 MB a Congress).
select relname, pg_size_pretty(pg_total_relation_size(oid)) as size
from pg_class where relname in ('vote_party_sides', 'member_unity', 'party_defections', 'member_missed_votes')
order by relname;

-- 8. Failed refreshes, if any (the sync records them and goes on).
select id, job, started_at, summary -> 'party_stats' ->> 'error' as error
from sync_runs where summary -> 'party_stats' ->> 'refreshed' = 'false' order by started_at desc limit 20;

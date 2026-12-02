-- Data checks for committees and their members (supabase/migrations/20261210000000_committees.sql).
-- Read only; run by hand in the Supabase SQL editor (or psql) after the first nightly run that loads
-- committees, and again after the switch to a new Congress. Not run by CI: it needs real data. Each
-- query says what to expect.
--
-- "Now" below is the Congress of the latest roster the sync wrote (committee_snapshots), and a
-- stint is running when its last_seen is that snapshot's day. A member's group is their caucus,
-- else their party (an independent who caucuses with a party counts with it, as on the vote pages),
-- from the term that covers the snapshot's day.

-- 1. The snapshots. Expect one row a night from the first load on, the latest from last night.
--    "Assignments recorded from" on the site is the first read_on of a Congress.
select congress, min(read_on) as first_read, max(read_on) as latest_read, count(*) as snapshots
from committee_snapshots group by congress order by congress;

select * from committee_snapshots order by read_on desc limit 5;

-- 2. Every committee code in bill_committees has a committees row and a name for the bill's
--    Congress. Expect no rows. A row here is a code the code mapping or the sources missed (or a
--    committee that no longer exists); the bill page shows such a code without a name.
select b.congress, bc.committee_code, count(distinct bc.bill_id) as bills,
       (c.code is not null) as has_committee_row
from bill_committees bc
join bills b on b.id = bc.bill_id
left join committees c on c.code = bc.committee_code
left join committee_congresses cc on cc.congress = b.congress and cc.code = bc.committee_code
where cc.code is null
group by 1, 2, 4 order by 1, 2;

-- 3. Names: how many came from each source, per Congress and chamber. Congress.gov should name
--    nearly all; congress-legislators fills only codes Congress.gov's list lacks. The nightly run
--    lists the codes only one source has in sync_runs.summary.committees (onlyInCongressGov,
--    onlyInLegislators).
select congress, chamber, name_source, count(*) as committees,
       count(*) filter (where parent_code is null) as full_committees
from committee_congresses group by 1, 2, 3 order by 1, 2, 3;

-- 4. One chair and one ranking member per full committee, on the latest roster. Expect no rows,
--    except where a committee's titles differ. On the roster of Dec 2, 2026 (the fixture) these
--    are: Senate Ethics, Intelligence and Indian Affairs (the minority's lead is Vice Chairman,
--    vice_chair); the Senate narcotics caucus (a chair from each side); the joint committees on
--    printing, taxation and the library (a majority vice chair, no ranking member); the Helsinki
--    Commission (one co_chair). Read the titles before calling a row wrong. Committees with no
--    roster at all aren't listed: Congress.gov lists commissions and joint committee codes that
--    congress-legislators has no roster for (hotl00, jcpk00, jcuc00, jhje00, jjec00 on Dec 2).
with latest as (select congress, max(read_on) as read_on from committee_snapshots group by congress
                order by congress desc limit 1),
running as (
  select m.* from committee_members m join latest l on l.congress = m.congress and m.last_seen = l.read_on
)
select cc.congress, cc.code, cc.name,
       count(*) filter (where r.title = 'chair') as chairs,
       count(*) filter (where r.title = 'ranking_member') as ranking_members,
       string_agg(distinct r.title, ', ') as titles
from committee_congresses cc
join latest l on l.congress = cc.congress
left join running r on r.congress = cc.congress and r.committee_code = cc.code
where cc.parent_code is null
group by 1, 2, 3
having count(r.bioguide_id) > 0
   and (count(*) filter (where r.title = 'chair') <> 1
    or count(*) filter (where r.title = 'ranking_member') <> 1)
order by 2;

-- 5. Every senator, and every House member but the Speaker (delegates and the Resident
--    Commissioner included), is on at least one committee. Expect one row: the Speaker. On the
--    roster of Dec 2, 2026 the party leaders (Jeffries, Scalise, Clark) and Pelosi weren't on one
--    either, nor two members whose terms began Sep 2 and Nov 30, 2026 (Wahab, Tedford): read
--    the rows by hand. Anyone else is a member the roster leaves out, or one it names under an ID
--    members doesn't hold (the nightly summary counts those: committees.unknownMembers).
with latest as (select congress, max(read_on) as read_on from committee_snapshots group by congress
                order by congress desc limit 1)
select t.chamber, t.state, t.district, m.bioguide_id, m.full_name
from terms t
join members m on m.bioguide_id = t.bioguide_id
cross join latest l
where t.start_date <= l.read_on and (t.end_date is null or t.end_date > l.read_on)
  and not exists (select 1 from committee_members cm
                  where cm.congress = l.congress and cm.bioguide_id = t.bioguide_id and cm.last_seen = l.read_on)
order by 1, 2, 3;

-- 6. The majority side of every committee is the chamber's majority group. Expect no rows. For a
--    joint committee, members from both chambers sit together; read its rows by hand.
with latest as (select congress, max(read_on) as read_on from committee_snapshots group by congress
                order by congress desc limit 1),
current_terms as (
  select t.bioguide_id, t.chamber::text as chamber, coalesce(t.caucus, t.party) as grp
  from terms t cross join latest l
  where t.start_date <= l.read_on and (t.end_date is null or t.end_date > l.read_on)
),
chamber_majority as (
  select distinct on (chamber) chamber, grp
  from (select chamber, grp, count(*) as n from current_terms group by 1, 2) x
  order by chamber, n desc
),
sides as (
  select cc.code, cc.name, cc.chamber, cm.side, ct.grp, count(*) as n
  from committee_members cm
  join latest l on l.congress = cm.congress and cm.last_seen = l.read_on
  join committee_congresses cc on cc.congress = cm.congress and cc.code = cm.committee_code
  join current_terms ct on ct.bioguide_id = cm.bioguide_id
  group by 1, 2, 3, 4, 5
)
select s.code, s.name, s.chamber, s.side,
       string_agg(s.grp || ' ' || s.n, ', ' order by s.n desc) as groups_on_side,
       max(maj.grp) as chamber_majority
from sides s
left join chamber_majority maj on maj.chamber = s.chamber
where s.side = 'majority'
group by 1, 2, 3, 4
having s.chamber = 'joint'
    or (array_agg(s.grp order by s.n desc))[1] is distinct from max(maj.grp)
order by 1;

-- 7. Independents sit on their caucus's side. Expect King and Sanders on the Democrats' side
--    (minority in the 119th Senate) and Kiley on the Republicans' side (majority in the 119th House):
--    side_of_caucus equals side on every row.
with latest as (select congress, max(read_on) as read_on from committee_snapshots group by congress
                order by congress desc limit 1),
current_terms as (
  select t.bioguide_id, t.party, coalesce(t.caucus, t.party) as grp
  from terms t cross join latest l
  where t.start_date <= l.read_on and (t.end_date is null or t.end_date > l.read_on)
),
running as (
  select cm.* from committee_members cm join latest l on l.congress = cm.congress and cm.last_seen = l.read_on
),
caucus_sides as (
  select r.committee_code, ct.grp, mode() within group (order by r.side) as side
  from running r join current_terms ct on ct.bioguide_id = r.bioguide_id
  where ct.party in ('Democrat', 'Republican')
  group by 1, 2
)
select m.full_name, ct.party, ct.grp as caucus, r.committee_code, r.side, cs.side as side_of_caucus
from running r
join current_terms ct on ct.bioguide_id = r.bioguide_id
join members m on m.bioguide_id = r.bioguide_id
left join caucus_sides cs on cs.committee_code = r.committee_code and cs.grp = ct.grp
where ct.party not in ('Democrat', 'Republican')
order by 1, 4;

-- 8. Stints of one member on one committee never overlap. Expect no rows.
select a.congress, a.committee_code, a.bioguide_id, a.first_seen, a.last_seen, b.first_seen, b.last_seen
from committee_members a
join committee_members b
  on b.congress = a.congress and b.committee_code = a.committee_code and b.bioguide_id = a.bioguide_id
 and b.first_seen > a.first_seen and b.first_seen <= a.last_seen;

-- 9. The latest snapshot's counts match the running stints. Expect assignments = running, and
--    members = distinct members.
with latest as (select * from committee_snapshots order by read_on desc limit 1)
select l.congress, l.read_on, l.assignments, count(*) as running, l.members, count(distinct cm.bioguide_id) as distinct_members,
       l.committees, count(distinct cm.committee_code) as committees_with_members
from latest l
join committee_members cm on cm.congress = l.congress and cm.last_seen = l.read_on
group by 1, 2, 3, 5, 7;

-- 10. Bill counts for the busiest committees. Expect House Judiciary, Ways and Means and Energy and
--     Commerce near the top; the counts keep growing while the bill load runs.
select cc.name, bc.*
from committee_bill_counts bc
left join committee_congresses cc on cc.congress = bc.congress and cc.code = bc.committee_code
order by bc.congress desc, bc.bills desc limit 20;

-- 11. Size of the committee tables (expected about 1 MB a Congress) and of the database (the
--     backfill stops at 430 MB).
select relname, pg_size_pretty(pg_total_relation_size(oid)) as total
from pg_class
where relname in ('committees', 'committee_congresses', 'committee_members', 'committee_snapshots',
                  'bill_committees', 'bill_committees_code_date_idx')
order by relname;

select pg_size_pretty(pg_database_size(current_database())) as database_size;

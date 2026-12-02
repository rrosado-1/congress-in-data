-- Data checks after the 119th Congress bill backfill. Read only; run by hand in the Supabase SQL
-- editor (or psql) once the backfill's cursor says "bills-done". Not run by CI: it needs real data.
-- Each query says what to expect.

-- 1. Bills stored per type against Congress.gov's listing counts (the backfill saves
--    pagination.count per type in its cursor). Expect stored = listed, or a few more when bills
--    were introduced after the pass read that type (the 30-minute sync adds those).
with c as (
  select cursor -> 'bills' as bills
  from sync_runs where job = 'backfill' and cursor ->> 'stage' in ('bills', 'bills-done')
  order by started_at desc limit 1
)
select t.bill_type, (c.bills -> 'listed' ->> t.bill_type)::int as listed, count(b.id) as stored,
       c.bills -> 'short' -> t.bill_type as short_after_sweep
from unnest(array['hr','s','hjres','sjres','hconres','sconres','hres','sres']) as t(bill_type)
cross join c
left join bills b on b.congress = 119 and b.bill_type = t.bill_type
group by t.bill_type, c.bills order by t.bill_type;

-- 2. Every stored bill has its actions, numbered 0..n-1 with no gaps. Expect no rows.
select b.id, count(a.seq) as actions, max(a.seq) as max_seq
from bills b left join bill_actions a on a.bill_id = b.id
where b.congress = 119
group by b.id
having count(a.seq) = 0 or max(a.seq) <> count(a.seq) - 1
limit 20;

-- 3. Laws: compare with the pagination.count of /law/119 (the probe workflow saves it).
select count(*) filter (where cardinality(laws) > 0) as bills_with_laws,
       count(*) filter (where cardinality(laws) > 1) as bills_with_several_laws
from bills where congress = 119;

-- 4. Cosponsor counts match the stored lists (withdrawn cosponsors are stored but not counted).
--    Expect no rows.
select b.id, b.cosponsor_count, count(c.bioguide_id) filter (where c.withdrawn_date is null) as standing
from bills b left join bill_cosponsors c on c.bill_id = b.id
where b.congress = 119
group by b.id, b.cosponsor_count
having b.cosponsor_count is distinct from count(c.bioguide_id) filter (where c.withdrawn_date is null)
limit 20;

-- 5. Members known only from bills (stubs): expect a handful at most (members who left before
--    congress-legislators' current list was read, or a newly sworn-in member).
select bioguide_id, full_name from members where is_stub order by bioguide_id;

-- 6. Votes and bills, linked. Expect: most roll calls on legislation 'agree'; 'file_only' for
--    votes on bills not stored (treaties, earlier Congresses) and amendments; few 'disagree'.
select coalesce(bill_link, 'neither') as bill_link, count(*) from votes where congress = 119 group by 1 order by 2 desc;
select id, bill_id as from_file, bill_id_from_actions as from_actions, question
from votes where bill_link = 'disagree' order by id limit 20;

-- 7. Roll calls cited by bill actions that aren't stored. Expect none, or only votes that are
--    quarantined (they're stored, so they don't show here) or not yet published by the sources.
select distinct c.vote_id
from bill_actions a cross join lateral unnest(a.vote_ids) as c(vote_id)
where not exists (select 1 from votes v where v.id = c.vote_id)
order by 1 limit 20;

-- 8. Storage checkpoint: the bill tables and the whole database (the guard stops at 430 MB).
select relname, pg_size_pretty(pg_total_relation_size(oid)) as total
from pg_class where relname in ('bills', 'bill_actions', 'bill_cosponsors', 'bill_committees')
union all
select 'database', pg_size_pretty(database_size_bytes());

-- 9. Derived status (PR 6): bills per stage. Expect every bill to have one (no null row), and
--    'introduced' or 'referred' to hold most of them.
select coalesce(status_stage, '(none)') as stage, count(*) from bills where congress = 119 group by 1 order by 2 desc;

-- 10. Every bill Congress.gov lists as a law is at Became law. Expect no rows. The nightly also
--     checks against /law/119 itself (sync_runs.summary.law_check).
select id, status_stage, status_detail, laws from bills
where congress = 119 and cardinality(laws) > 0 and status_stage is distinct from 'became_law'
order by id limit 20;

-- 11. Actions the status patterns couldn't place: how many bills and actions, then the most common
--     wordings (numbers folded). Expect a small share of bills; each wording here is a pattern to add
--     in packages/sync/src/bills/status.ts (after which `npm run sync:status` recomputes).
select count(*) as bills_with_unmapped, coalesce(sum(cardinality(status_unmapped)), 0) as unmapped_actions,
       round(100.0 * count(*) / nullif((select count(*) from bills where congress = 119), 0), 2) as pct_of_bills
from bills where congress = 119 and status_unmapped is not null;
select regexp_replace(left(u.text, 160), '[0-9]+', '#', 'g') as wording, count(distinct b.id) as bills, min(b.id) as example
from bills b cross join lateral unnest(b.status_unmapped) as u(text)
where b.congress = 119
group by 1 order by 2 desc, 1 limit 25;

-- 12. The status points at a real action: status_seq within the bill's actions and status_date that
--     action's date. Expect no rows.
select b.id, b.status_seq, b.status_date, a.action_date
from bills b left join bill_actions a on a.bill_id = b.id and a.seq = b.status_seq
where b.congress = 119 and b.status_stage is not null and b.status_seq is not null
  and a.action_date is distinct from b.status_date
order by b.id limit 20;

-- Phase 4, PR 13: how many of the bills referred to a committee have no stage yet.
--
-- committee_bill_counts' funnel (referred_reported, referred_passed_chamber, referred_became_law)
-- reads bills.status_stage. A bill stored before stages were derived, or loaded since and not yet
-- reached by status maintenance, has a null stage and counts as neither reported nor passed, so the
-- funnel undercounts until every stage is filled (Dec 2026: 2,917 of 3,152 bills). The committee
-- page reads this view to leave those bills out of the funnel's shares and say how many there are.
--
-- A view of its own rather than a new column on committee_bill_counts, so the committees migration
-- stays safe to re-run (create or replace view can't drop a column a later migration added; see
-- supabase/tests/committees.sql). One row per Congress and code with at least one such bill.
-- Safe to re-run.

create or replace view committee_unstaged_referrals with (security_invoker = true) as
select
  b.congress,
  bc.committee_code,
  count(distinct bc.bill_id)::int as referred_no_stage
from bill_committees bc
join bills b on b.id = bc.bill_id
where bc.activity = 'Referred to' and b.status_stage is null
group by b.congress, bc.committee_code;

-- Visitors read it and nothing else, like committee_bill_counts (Supabase grants new objects to
-- anon by default).
revoke all on committee_unstaged_referrals from public, anon, authenticated;
grant select on committee_unstaged_referrals to anon, authenticated;

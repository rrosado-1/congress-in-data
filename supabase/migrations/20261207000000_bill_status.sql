-- Phase 2, PR 6: the derived bill status. Safe to re-run.
--
-- The sync derives each bill's stage from its actions (packages/sync/src/bills/status.ts, a port of
-- unitedstates/congress bill_info.py) and writes it with the actions, in one transaction:
--   status_stage    one of the twelve stages (the check constraint from the bills migration)
--   status_date     the date of the action that set the stage
--   status_detail   bill_info's finer code: PASS_OVER:HOUSE, PROV_KILL:SUSPENSIONFAILED, ENACTED:SIGNED ...
-- and, added here:
--   status_seq      bill_actions.seq of that action, so the site and the feed can cite it. No foreign
--                   key: a bill's actions are deleted and inserted again whenever it changes.
--   status_unmapped texts of actions no pattern could place (at most 20, each cut to 500
--                   characters), null when none. They leave the stage where it was; the data checks
--                   (supabase/checks/bills.sql) count them so the patterns can be extended.

alter table bills
  add column if not exists status_seq      smallint check (status_seq >= 0),
  add column if not exists status_unmapped text[] check (status_unmapped is null or cardinality(status_unmapped) between 1 and 20);

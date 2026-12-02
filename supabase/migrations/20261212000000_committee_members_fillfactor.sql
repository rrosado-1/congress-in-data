-- Phase 5, PR 21: room on committee_members' pages for the nightly updates.
--
-- Every night the committee step moves each running stint's last_seen to the day (about 3,900
-- rows), and Postgres writes a new version of each row. With the table's pages full, each new
-- version goes to another page and every index gets a new entry, leaving a dead row and dead index
-- entries behind each night. last_seen, side, rank and title aren't indexed, so with free space on
-- the same page the update can be HOT (heap-only): no new index entries, and the dead version is
-- reclaimed as the page is next read. Leaving 30% of each page free gives the nightly update room.
--
-- fillfactor applies to pages written from now on. Maintenance's VACUUM FULL committee_members
-- (Actions > Sync maintenance, task maintenance) rewrites the existing pages with it; until then
-- the change only helps as pages fill again. After a week of nightly runs, compare n_tup_hot_upd
-- with n_tup_upd in pg_stat_user_tables for committee_members.
--
-- Safe to re-run.

alter table committee_members set (fillfactor = 70);

-- Whether a Congress's bill load has finished, for the notes on the home and committee pages.
--
-- The site used to say the bill load was still running whenever the latest backfill run ended
-- 'running' or 'partial'. A pass that reads every type but still has a few bills it couldn't read
-- also ends 'partial' (for a person to look at), and nothing resumes it, so the note stayed up for
-- good. What matters to a visitor is whether every type has been read once: the backfill saves
-- stage 'bills-done' in its cursor when a pass finishes. A later pass started by hand writes
-- 'bills' again while it rereads the listings, but the bills are already stored, so one finished
-- pass is enough.
--
-- So the load counts as unfinished only while a pass of that Congress has started (stage 'bills')
-- and none has finished. A Congress no pass has started reads as finished: from Jan 3, 2027 the
-- 30-minute sync stores the 120th's bills as they're introduced and the backfill targets the 119th,
-- so waiting for a 120th pass would keep the note up for good. (Before any bills are stored, the
-- home page says so separately.)
--
-- The cursor isn't readable by visitors (only id, job, started_at, finished_at and status are), so
-- this is a security definer function that returns one boolean.

create or replace function bill_load_finished(p_congress int)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
      select 1 from sync_runs r
      where r.job = 'backfill' and r.cursor ->> 'stage' = 'bills-done' and r.cursor ->> 'congress' = p_congress::text
    )
    or not exists (
      select 1 from sync_runs r
      where r.job = 'backfill' and r.cursor ->> 'stage' = 'bills' and r.cursor ->> 'congress' = p_congress::text
    )
$$;

revoke all on function bill_load_finished(int) from public;
grant execute on function bill_load_finished(int) to anon, authenticated;

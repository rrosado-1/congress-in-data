-- Start the 30-minute and nightly syncs from a timer in the database, as well as from GitHub.
--
-- GitHub's own schedules barely fire for this repository: between Dec 2 and Dec 5, 2026 the
-- 30-minute sync started itself a handful of times a day instead of 48, and the nightly ran up to
-- nine hours late. So the Dec 4 and Dec 5 nightly health checks failed on "Incremental sync is recent".
--
-- pg_cron (a timer) and pg_net (web requests) come with Supabase's free plan. At the same minutes
-- as the GitHub schedules, the timer asks GitHub to start the workflow (a workflow_dispatch). The
-- GitHub schedules stay as a backup; a second start in the same slot waits behind the first in
-- the "sync" concurrency group and finds nothing new. That group holds one running and one waiting
-- run, so a third start cancels the waiting one; a cancelled nightly shows as cancelled in Actions.
--
-- The request needs a GitHub token that may start this repository's workflows (a fine-grained
-- token limited to this repository, with Actions: read and write). The owner stores it himself in
-- Supabase Vault, so it never sits in this repository:
--   select vault.create_secret('<token>', 'github_dispatch_token');
-- Until that secret exists the timer runs and does nothing. GitHub's reply to each request is kept
-- by pg_net for six hours in net._http_response (204 means the run was started).
--
-- Not the backfill: a workflow_dispatch always starts a full backfill run, while its hourly
-- schedule only resumes one that stopped part way.
--
-- Postgres without these extensions (CI) skips all of it.

do $migration$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron')
     or not exists (select 1 from pg_available_extensions where name = 'pg_net')
     or not exists (select 1 from pg_namespace where nspname = 'vault') then
    raise notice 'pg_cron, pg_net or Vault is not available here; the sync timer is not set up';
    return;
  end if;

  create extension if not exists pg_net with schema extensions;
  create extension if not exists pg_cron;

  -- Not in public, so the site's API never exposes it.
  create schema if not exists sync_timer;
  revoke all on schema sync_timer from public;

  execute $fn$
    create or replace function sync_timer.dispatch(workflow text)
    returns bigint
    language plpgsql
    security definer
    set search_path = ''
    as $body$
    declare
      token text;
    begin
      if workflow not in ('sync-incremental.yml', 'sync-nightly.yml') then
        raise exception 'sync_timer.dispatch: unknown workflow %', workflow;
      end if;
      select decrypted_secret into token from vault.decrypted_secrets where name = 'github_dispatch_token';
      if token is null or btrim(token) = '' then
        return null;  -- no token stored yet: nothing to do
      end if;
      return net.http_post(
        url := 'https://api.github.com/repos/rrosado-1/congress-in-data/actions/workflows/' || workflow || '/dispatches',
        body := jsonb_build_object('ref', 'main'),
        headers := jsonb_build_object(
          'Authorization', 'Bearer ' || btrim(token),
          'Accept', 'application/vnd.github+json',
          'X-GitHub-Api-Version', '2022-11-28',
          'User-Agent', 'congress-in-data-sync-timer',
          'Content-Type', 'application/json'
        ),
        timeout_milliseconds := 10000
      );
    end;
    $body$
  $fn$;
  revoke all on function sync_timer.dispatch(text) from public, anon, authenticated;
  revoke all on schema sync_timer from anon, authenticated;

  -- Same minutes as .github/workflows/sync-incremental.yml and sync-nightly.yml (UTC).
  -- cron.schedule replaces a job of the same name, so running this again changes nothing.
  perform cron.schedule('sync-incremental', '7,37 * * * *', $$select sync_timer.dispatch('sync-incremental.yml')$$);
  perform cron.schedule('sync-nightly', '17 8 * * *', $$select sync_timer.dispatch('sync-nightly.yml')$$);
end
$migration$;

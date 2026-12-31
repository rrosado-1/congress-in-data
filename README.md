# congress-in-data

A public site that shows what the US House and Senate do: every roll call, every bill's progress, and how each party and member votes. Every number traces back to an official record.

A TypeScript sync on GitHub Actions copies data from Congress.gov, the House Clerk, senate.gov and congress-legislators into Supabase Postgres. A pre-rendered Next.js site on Vercel reads only from that copy. Everything runs on free tiers.

**Status:** Phases 1 to 4 are built: every House and Senate roll call of the 119th Congress, bills and their stages, members, committees, party statistics and the activity feed, and the sync is ready for the 120th Congress (January 3, 2027). Phase 5 is under way: monitoring, search metadata and the sitemap, and the `/data` page's sources, credits, corrections and privacy notes.

## Layout

```
apps/web/                 Next.js App Router site (deployed to Vercel)
  app/                    Routes: /, /votes, /bills, /members, /parties, /committees, ...
  app/api/revalidate/     Secret-protected endpoint the sync job calls after a run
  app/api/report/         "Report a problem" form: Turnstile check, then a server-side insert
  app/api/health/         Data freshness as JSON: 200 while the incremental sync is recent, 503 otherwise
  lib/supabase.ts         Read-only Supabase client (publishable/anon key + row-level security)
  lib/bills.ts            Bill reads for /bills and the bill pages; lib/bill-view.ts holds the pure helpers they use
packages/sync/            Sync job (run by GitHub Actions)
  openapi/                Congress.gov OpenAPI spec (committed copy)
  src/congress-gov/       Typed API client; schema.ts is generated, don't edit it
  src/sources/            House Clerk XML, senate.gov XML, congress-legislators
  src/bills/              Bills from Congress.gov: parsers, store, backfill, 30-minute sync, vote links
  scripts/probe-bills.ts  Saves real Congress.gov bill responses (the "Probe Congress.gov bills" workflow)
  src/jobs/               incremental, nightly, backfill, check, maintenance
  src/sessions.ts         Which sessions a run reads (both, in the week after a session starts)
  test/rollover.test.ts   The January 2027 changeover, rehearsed day by day with a fake clock
  test/fixtures/congress-gov/bills/  Synthetic bill responses (see its README)
supabase/migrations/      Database schema (SQL, applied in filename order)
supabase/tests/           SQL checks CI runs after the migrations (reports lockdown, request ledger, Speaker elections, backfill resume, bills, activity feed, party statistics, committees)
supabase/checks/          Data checks to run by hand on the live database (bills.sql after the bill backfill, party_stats.sql once the party statistics are filled)
.github/workflows/        CI, sync jobs, migrations
```

## Data sources

| Data | Source | Notes |
| --- | --- | --- |
| House roll calls | Clerk of the House XML (`clerk.house.gov/evs/{year}/roll{NNN}.xml`) | Every vote, including non-legislative ones. Cross-checked nightly against Congress.gov `/house-vote`. We found no stated terms of use. |
| Senate roll calls | senate.gov XML (`/legislative/LIS/roll_call_votes/...`) | The Congress.gov API has House roll calls; we found no Senate roll-call data in it. senate.gov returned 403 after ~47 requests at one a second (Dec 1, 2026), so the sync asks for one file every 3 seconds and backs off on 403. We found no stated reuse terms on senate.gov. |
| Bills, actions, cosponsors, committee referrals, laws, committee names, the House vote cross-check | Congress.gov API v3 (Library of Congress) | 5,000 requests an hour per key. No licence is stated for its data; the API's "Legal" link goes to the Library of Congress's general legal page (loc.gov/legal) and its conditions. |
| Members, terms, ID crosswalk, party periods, committee rosters | [unitedstates/congress-legislators](https://github.com/unitedstates/congress-legislators) | Maintained by volunteers' edits and automated imports, per its README. CC0. |
| Bill-status rules | [unitedstates/congress](https://github.com/unitedstates/congress) (`bill_info.py`, ported in `packages/sync/src/bills/status.ts`) | Community-run. CC0. |

The site's `/data` page says the same, checked against each source's own pages on Dec 2, 2026.

## Setup

These steps need your accounts, so they're yours to do. Nothing here costs money. Don't add a payment method to GitHub; without one, Actions usage stops at the free allowance instead of being billed.

### 1. Get a Congress.gov API key

Sign up at https://api.data.gov/signup/. The key arrives by email.

### 2. Create a Supabase project

1. Create a free project at https://supabase.com/dashboard. Pick a US East region and save the database password somewhere safe.
2. Copy these three values:
   - **Database connection string:** click **Connect** at the top of the project, choose **Session pooler**, and copy the URI. Replace `[YOUR-PASSWORD]` with the database password. Use the session pooler, not the direct connection: it works over IPv4, which GitHub's runners need.
   - **Project URL:** Project Settings > API.
   - **Anon (public) key:** Project Settings > API Keys. The newer publishable key works too. This key is safe to expose; row-level security limits it to reading published data.

### 3. Add GitHub Actions secrets

In this repo, go to Settings > Secrets and variables > Actions > **New repository secret** and add:

| Secret | Value | Needed for |
| --- | --- | --- |
| `CONGRESS_GOV_API_KEY` | Your api.data.gov key | Sync |
| `SUPABASE_DB_URL` | The session pooler connection string, with your password filled in | Migrations and sync |
| `REVALIDATE_SECRET` | A random string: `openssl rand -hex 32` | Telling the site to refresh (after step 6) |
| `REVALIDATE_URL` | `https://<your-site>.vercel.app/api/revalidate` | Same (after step 6) |

Never commit these values. `.env` files are git-ignored; copy from the `.env.example` files for local work.

### 4. Create the database tables

Go to Actions > **Database migrations** > **Run workflow**. After that, any new file in `supabase/migrations/` is applied automatically when it's merged to `main`.

To apply them from your own machine instead:

```sh
npx supabase@3.5.0 db push --remote="$SUPABASE_DB_URL"
```

### 5. Check the setup, then turn on the syncs

1. Go to Actions > **Sync check** > **Run workflow**. It confirms the API key works, the tables exist, and senate.gov, clerk.house.gov and congress-legislators are reachable. It spends one API request and writes nothing. It also confirms the senate.gov and House Clerk URL patterns against live files, which the build plan still lists as unverified.
2. When it passes, add a repository **variable** (Settings > Secrets and variables > Actions > Variables tab): `SYNC_ENABLED` = `true`. The incremental sync (every 30 minutes) and nightly reconcile only run while it's set.
3. GitHub's own schedules started runs late or skipped them, sometimes for hours, so a timer in the database starts the 30-minute sync and the nightly reconcile (migration `20261216000000_sync_timer.sql`, using Supabase's `pg_cron` and `pg_net`). The two workflows have no GitHub schedule of their own. It needs a GitHub token allowed to start this repository's workflows:
   - On GitHub: Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token. Repository access: **Only select repositories**, this repository. Repository permissions: **Actions: Read and write**. Nothing else.
   - In Supabase: Integrations > Vault > Add new secret, named `github_dispatch_token`, with the token as its value. (`select vault.create_secret('<token>', 'github_dispatch_token');` in the SQL editor also works, but leaves the token in the editor's query history.)

   Until the secret exists, the timer does nothing: the 30-minute and nightly syncs only run when started by hand, and only the backfill's hourly GitHub schedule runs. GitHub's reply to each request stays in `net._http_response` for six hours; 204 means the run started. When the token expires, replace the `github_dispatch_token` secret in Vault. The timer also resumes a pending backfill at minute 53 of each hour (migration `20261217000000_backfill_timer.sql`): it asks `backfill_pending()` first and starts the backfill workflow only when one is pending, with `resume=true`, so the workflow checks again (with `SYNC_SIZE_LIMIT_MB`), skips the run while `SYNC_ENABLED` is unset or another backfill run is queued or running. To stop the timer, delete that secret, or run `select cron.unschedule('sync-incremental'); select cron.unschedule('sync-nightly'); select cron.unschedule('sync-backfill-resume');`. While `SYNC_ENABLED` is unset, the runs it starts are skipped but still listed in Actions. The migration names this repository in the request URL, so a fork needs its own name there.

### 6. Deploy the site to Vercel

1. Import this repo at https://vercel.com/new on the Hobby plan.
2. Set **Root Directory** to `apps/web`. Vercel detects Next.js and the npm workspace.
3. Add environment variables: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (or the legacy `NEXT_PUBLIC_SUPABASE_ANON_KEY`) and `REVALIDATE_SECRET` (the same value as the GitHub secret).
4. Once it's deployed, add the `REVALIDATE_URL` GitHub secret from step 3.

### 7. Turn on the "Report a problem" form

Visitors can't write to the database directly. The form sends a Cloudflare Turnstile token to `/api/report`, which checks it with Cloudflare and inserts the report with a server-only key. The database itself refuses more than 5 reports per visitor per hour, 200 per hour overall, or 1,000 unread.

1. In the Cloudflare dashboard (free account), go to **Turnstile** > **Add widget**. Add your site's hostname (for example `congress-in-data.vercel.app`), widget mode **Managed**. Copy the **site key** and **secret key**.
2. In Supabase, Project Settings > **API Keys**, create a **secret key** (`sb_secret_...`). Supabase recommends these over the legacy `service_role` key, which it retires at the end of 2026.
3. Add these Vercel environment variables (Production and Preview), then redeploy:

| Variable | Value | Visible to browsers? |
| --- | --- | --- |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Turnstile site key | Yes, by design |
| `TURNSTILE_SECRET_KEY` | Turnstile secret key | No |
| `SUPABASE_SECRET_KEY` | Supabase secret key | No. It bypasses row-level security, so never prefix it with `NEXT_PUBLIC_` |

The route only accepts a Turnstile token solved for the form's `report` action on the site's own hostname. If the site answers on more than one hostname (say a custom domain and `*.vercel.app`), list them in an optional `TURNSTILE_EXPECTED_HOSTNAME` variable, comma-separated; by default the hostname the report was posted to is expected.

Until all three, and `NEXT_PUBLIC_SUPABASE_URL`, are set (a value of only spaces counts as unset), the form says reports aren't switched on yet and `/data` sends people to the repository's GitHub issues instead. `/data` reads these four when it's built, so redeploy after setting them. Read reports in the Supabase table editor (`data_reports`) and set `status` as you triage them.

## Local development

Node 22 or later (see `.nvmrc`).

```sh
npm install
npm run dev                  # site at http://localhost:3000 (copy apps/web/.env.example to apps/web/.env.local)
npm test                     # unit tests
npm run typecheck
```

Run a sync job locally against your Supabase database (copy `packages/sync/.env.example` to `packages/sync/.env`):

```sh
cd packages/sync
node --env-file=.env --import tsx src/cli.ts check
node --env-file=.env --import tsx src/cli.ts backfill
```

A long backfill can also run from an always-on machine this way, without the 6-hour GitHub Actions limit.

### Regenerating the Congress.gov client

The spec is committed so builds are reproducible. To pick up API changes:

```sh
npm run fetch:api-spec -w @cid/sync   # downloads the latest openapi.json
npm run generate:api                  # regenerates src/congress-gov/schema.ts
```

CI fails if `schema.ts` doesn't match the committed spec.

## How the sync works

| Workflow | When | What it does (once Phase 1 and 2 land) |
| --- | --- | --- |
| Sync (incremental) | Every 30 minutes at :07 and :37, started by the database timer | New and corrected roll calls from both chambers; bills changed since the last run |
| Sync (nightly reconcile) | 3:17 a.m. Eastern, started by the database timer | Members from congress-legislators; committees and their members from Congress.gov and congress-legislators (see Committees below); member photo links and credits from Congress.gov's member list (see Member photos below); House votes cross-checked against Congress.gov; every vote linked again to the bills whose actions cite it; those bills' status recomputed, and Congress.gov's list of laws checked against the stored status |
| Sync (backfill) | By hand; an hourly schedule at :23, and the database timer at :53, resume one that stopped part way | Phase 1: members, then every 119th Congress roll call in both chambers and the House cross-check. Phase 2: every bill and resolution of the 119th Congress (see Bills below). Re-running is safe: unchanged House files, Senate votes already published and bills that haven't changed are skipped |
| Sync maintenance | By hand | Task `maintenance`: reclaims dead space (`VACUUM FULL raw_payloads` and `committee_members`, then `REINDEX INDEX CONCURRENTLY` on `member_votes_pkey` and `member_votes_member_idx`), marks runs killed mid-way as failed, logs the database size before and after. Task `status`: recomputes every stored bill's status (see Bill status below) |
| Sync check | By hand | Confirms secrets and every source, and probes the next session's addresses (report only) |
| Sync health | By hand, and at the end of every nightly run | Reads `sync_runs` and a few counts and fails when something needs a look (see Health check below). Writes nothing, no Congress.gov requests |
| Probe Congress.gov bills and committees | By hand | Saves real responses as an artifact, to check parsers and test fixtures against: `bills` (about 20 bill responses) or `committees` (Congress.gov's committee lists and two details, about 8 requests, and congress-legislators' two committee files, with each file's shape printed in the log). Writes nothing |
| Database migrations | On merge to `main`, or by hand | Applies new files in `supabase/migrations/` |
| CI | Every PR | Typecheck, tests, site build, generated client up to date, migrations apply on a clean Postgres |

Every run writes a row to `sync_runs`, which drives the site's "Updated" stamps (cache tag `sync-status`, refreshed after every run) and lets a backfill resume. The incremental and nightly syncs share one lane and never overlap; the backfill has its own lane (concurrency group `sync-backfill`), so a six-hour backfill doesn't hold up the 30-minute sync. The Congress.gov key goes in a header so it never shows in logs, 429 or 5xx responses are retried with backoff, and senate.gov and clerk.house.gov are fetched at about one request a second (senate.gov every 3 seconds).

### Request ledger, time and size limits

- **Shared hourly ledger.** The key allows 5,000 Congress.gov requests an hour. Every job takes requests from the `api_requests` table through `take_api_requests()`, 25 at a time, so jobs running side by side can't overspend between them. Shares per hour: backfill 3,500, incremental 1,400 (at most 700 a run), nightly 100. Unspent requests aren't lent to another job. When its share is spent, the backfill waits for the next hour if it has time left; the others stop and end as `partial`.
- **Per-run ceiling.** Each job also has a per-run ceiling (backfill 21,000, incremental 700, nightly 100). `SYNC_REQUEST_BUDGET`, or the backfill workflow's input, replaces it.
- **Time limit.** A run stops itself at 330 minutes (`SYNC_TIME_LIMIT_MINUTES`, an optional repository variable), before the workflow's 350-minute timeout kills it. The health check counts a run as stuck 30 minutes past this limit.
- **Size guard.** Before each batch the backfill checks `database_size_bytes()` and stops at 430 MB (`SYNC_SIZE_LIMIT_MB`, also settable as a repository variable; anything but a plain positive number means the default), leaving room under the free 500 MB. The nightly job records the size in its `sync_runs.summary`.
- **Resume.** A run that stops on one of these limits ends as `partial` with the reason in `sync_runs.stop_reason`. Once an hour the backfill workflow asks the database `backfill_pending()` (a single `psql` query, before installing anything) and starts a backfill only if the latest one stopped that way; after a size stop it waits until the database is back under the limit. Runs killed mid-way (the Actions timeout, a manual Cancel) are looked past, so they don't end the chain. A run that failed during the bill pass (for example when Congress.gov stops answering) resumes from its saved cursor too. After three failed or killed runs in a row it stops resuming: something keeps failing, and a person should look. Starting a backfill by hand restarts the chain. A run also stops itself at its time limit between any two requests, not only between batches. With no backfill pending, or another backfill run queued or running, the resume run ends in seconds. Like the other syncs, it only runs while `SYNC_ENABLED` is `true`.

### Bills

Bills come from Congress.gov: the item (title, sponsor, policy area, latest action, laws, counts), then each list the item says isn't empty: actions, cosponsors (including withdrawn ones), committee and subcommittee activity. A bill costs about 3.5 requests. CRS summaries and subjects are read apart from bills (below). Listings give only the day a bill changed, so a bill can be listed again after it was read; when its item still has the stored `updateDate`, only the item is read (one request) and the stored lists are kept. To make the next pass re-read bills whole, clear both columns that decide this: `update bills set fetched_at = null, api_update_date = null` (with a `where` for just some). Each is written in one transaction: the `bills` row is an upsert that never puts an older copy over a newer one (by Congress.gov's `updateDate`), and its lists are replaced whole. Actions are stored oldest first (`bill_actions.seq`), with the roll calls each one records (`vote_ids`) and the committees it names (`committee_codes`); an action Congress.gov lists twice word for word, for the same committees, is stored once. Committee activity names are stored in one case ("Referred to", whether Congress.gov wrote "Referred To" or "Referred to"). A sponsor or cosponsor congress-legislators doesn't list gets a stub `members` row (`is_stub`) until it does; the vote sync ignores stubs, so a vote by someone only known as a stub stays quarantined until the member refresh fills the real row. Every Congress.gov request attempt gives up after 60 seconds, counted from when it's sent (after any 429 pause). The bill's status (below) is derived from the actions in the same transaction.

- **Backfill (119th Congress only).** After the votes, the backfill reads `/bill/119/{type}` for the eight types, 250 at a time, and every bill on each page, 4 requests in flight, about one a second (the backfill's 3,500 an hour). It saves its cursor (`sync_runs.cursor.bills`: type, offset, when the pass started, bills that failed) after every page, so a run that stops on its budget, time or size limit, or is killed, picks up at the page it was on, and bills already read in this pass cost nothing. The hourly resume check counts a killed run inside the bill stage as pending too. When a type's last page is read, the stored count is compared with the listing's `pagination.count`; a type that comes up short is read once more. Bills that failed are tried once more at the end of the pass, and any still failing are listed in the run's skipped sources. About 63,000 requests in all, roughly 18 hours of the backfill's share. Running the backfill again by hand starts a new pass that reads only bills whose listing shows a change.
- **30-minute sync.** After the votes, first any bill that failed on an earlier run, then `/bill/{congress}?fromDateTime=...&toDateTime=...` for the 119th (and the 120th from January 3, 2027) from an hour before the last finished window's newest update to now, then each listed bill that changed, within the run's 700 requests and 15 minutes. A listing's order can differ from one page to the next, so a window is never read by page offset: when a listing counts more bills than a page holds (250), it's asked for again with half the time span, until each time slice fits on one page (only a 2-second slice that still doesn't fit is read by offset, and bills it can't show are listed in the run's error). The cursor (`sync_runs.cursor.bills`) is saved after every slice, so a run that stops on its budget, the hourly quota or the 15 minutes keeps its window, and the next run goes on from the last finished slice without paying for bills already read. Congress.gov's count can be higher than what it lists; a short page whose count fits on one page is taken as whole after one more request shows nothing past it (`shortListings` in the run summary). While no bill of a new Congress is stored, its listing is read from its January 3, and a 404 for its bills or summaries means Congress.gov doesn't list them yet; after that a 404 fails the bill step and keeps the window. The 15 minutes also cut a request in flight, even while its answer is being read. A bill that fails makes the run `partial` and is listed in its error; it's read again, whole, at the start of each later run, up to 12 runs (about 6 hours), and then given up (listed as such) until Congress.gov lists it as changed again.
- **Votes and bills.** `votes.bill_id` comes from the vote file. `reconcile_vote_bills()`, run after every bill sync and nightly, writes the bill whose actions cite a roll call into `votes.bill_id_from_actions`. `votes.linked_bill_id` is the file's bill, else the actions'; `votes.bill_link` says how the two compare (`agree`, `file_only`, `actions_only`, `disagree`), and the run summary (`vote_bill_links`) lists disagreements and roll calls cited by actions that aren't stored.
- **Cache tags.** `bills` and `bill:{id}` for each bill written (the first 1,000 a run; after that only `bills`), and `votes` and `vote:{id}` for each vote whose linked bill changed, with both the new and the old bill.
- **Fixtures.** The parsers were checked against real Congress.gov responses saved by Actions > **Probe Congress.gov bills and committees** with `bills` (the API key stays in the environment; saved URLs have `api_key` removed). Those are in `packages/sync/test/fixtures/congress-gov/bills/real/`, byte for byte; `synthetic/` holds made-up responses for cases the probe didn't catch (a veto, a withdrawn cosponsor). That folder's README says which is which and what's still unconfirmed. Senate actions come without a source-system code; the parser fills it in from the name ("Senate" is 0).
- **After the backfill**, run the queries in `supabase/checks/bills.sql`: stored counts against the listing, actions, laws, cosponsor counts, stub members, vote links, the database size, and the derived status (bills per stage, laws not at Became law, unmapped actions).

### Bill status

Each bill's stage is derived from its actions by `packages/sync/src/bills/status.ts`, a port of the [unitedstates/congress](https://github.com/unitedstates/congress) `bill_info.py` rules, and stored with the actions:

- `bills.status_stage`: one of twelve (`BILL_STAGES`): Introduced, Referred to committee, Reported by committee, Passed one chamber, Passed both chambers, Presented to President, Became law, Vetoed, Veto overridden, Failed passage, Agreed to (where a simple or concurrent resolution ends) and Sent to the states (a constitutional amendment).
- `status_date` and `status_seq`: the date and `bill_actions.seq` of the action that set the stage.
- `status_detail`: `bill_info`'s finer code (`PASS_OVER:HOUSE`, `PROV_KILL:SUSPENSIONFAILED`, `ENACTED:SIGNED`...), for checking against GovTrack.
- `status_unmapped`: actions no pattern could place (null when none, at most 20 kept). They leave the stage where it was. Each run's bill summary counts them (`unmappedBills`, `unmappedActions`), and check 11 in `supabase/checks/bills.sql` lists the most common wordings.

Congress.gov often records one step two or three times (the chamber's own record and the Library of Congress's copy, which adds a "Passed/agreed to in House:" prefix and a code); records on the same day with the same wording, or citing the same roll call, count as one step, unless they name different committees (two committees' mark-ups on one day are two steps). A roll call's stored result (`votes.result`) outranks the Library of Congress code, which outranks the wording. A bill whose item lists a law is at Became law whatever its actions say.

A bill's actions only change when the sync stores the bill again, which rewrites its status, but a roll call stored after its bill can change a result. So the nightly run recomputes the bills whose actions cite a roll call, from the stored actions and roll calls, and writes the ones that changed (`sync_runs.summary.bill_status`, with the most common unmapped wordings among them). Next it gives a stage to bills that have stored actions but none: the same recompute as the `status` task, limited to those bills, oldest id first, at most `SELF_HEAL_STAGE_LIMIT` a night (an optional repository variable, default 5,000; 0 turns it off). It makes no Congress.gov requests, and it records how many it found, fixed and left, and any it couldn't derive, in `summary.stage_heal`. It then reads Congress.gov's `/law/{congress}` list (one request per 250 laws) and lists any law whose bill is stored at another stage, or isn't stored yet (`summary.law_check`; expect `notBecameLaw: 0`). After changing the patterns, recompute every bill: Actions > **Sync maintenance** with task `status`, or `npm run sync:status` locally (`npm run sync:status -- 119` for one Congress). It uses no Congress.gov requests, and it's safe alongside the other syncs: a bill the sync stores again while the recompute runs keeps the status stored with its newer actions (counted as `skipped`). A bill whose status can't be derived is logged, counted (`failed`) and left as it was, and the rest go on. Actions Congress.gov lists out of date order are put in date order first.

### Bill pages

`/bills` lists the bills of a Congress (the current one by default; `?congress=119` once the 120th starts), newest action first, 50 a page, with filters for type, stage and the chamber a bill started in, and a search box that takes a bill number ("H.R. 30", "hr30", "30") or words that must all be in the title. A policy area filter (`?policy=...`) and a topic filter (`?subject=...`, one CRS subject, exact) are reached from a bill page; `/bills/topics` lists every subject used in a Congress, A to Z, with its count of bills (`bill_subject_counts()`). Until the backfill stores the first bills, the list says they're still loading.

**Summaries and topics.** The Congressional Research Service writes a summary of most bills (often weeks after a version) and tags each with legislative subjects. Neither changes a bill's `updateDate`, so both are read apart from the bill sync, in the 30-minute run after the votes and bills (`packages/sync/src/bills/extras.ts`, migration `20261219060000_bill_summaries_subjects.sql`):

- **Summaries.** `/summaries/{congress}` lists every summary version by its update time. Each run reads the listing from a day before the newest update stored for the Congress (the first run reads from January 1 of the Congress's first year: about 27 requests for the 119th's 6,700 summaries), oldest update first, and keeps each bill's newest version only (`bill_summaries`, one row a bill: the version's action and date, and its text as plain text). The text is Congress.gov's HTML turned into blocks separated by a blank line: a block starting `# ` was a wholly bold paragraph (usually the short title), one starting `• ` a list item. A version is replaced only by a later one (by action date, then update time). The 119th's newest summaries came to about 6 MB on Dec 9, 2026. `sync_runs.summary.bill_summaries` counts what was read and written.
- **Topics.** Subjects are stored on the bill (`bills.subjects`, sorted, with a GIN index for the topic filter; `subjects_checked_at` is when they were last read). Each run reads `/bill/{congress}/{type}/{number}/subjects` for up to 300 bills (fewer when the run's request budget is short, keeping 50 in reserve): bills never read first, then bills Congress.gov changed since their subjects were read (`api_update_date`), then at most 60 bills of the current Congress last read over two weeks ago, oldest first. A closed Congress's bills are read again only when they change. The 119th's first read takes about 70 runs (a day and a half). A 404 is stored as no subjects. A bill that fails is logged in `sync_runs.summary.bill_subjects`, stamped (`subjects_failed_at`) and tried again after six hours, so it can't hold up the others; after 20 failures in one run the step stops and the run ends partial. The policy area stays on `bills.policy_area` as before. About 2 subjects a bill on average, so a few MB a Congress.

`/bills/{congress}/{type}/{number}` (`/bills/119/s/5`) shows the bill's title, sponsor and cosponsors (with party as of the day they introduced or signed on; withdrawn cosponsors apart), a stage tracker, its laws, the roll calls linked to it (`votes.linked_bill_id`) with party tallies, related votes its actions cite but the roll call record files under another measure (a rule), the actions oldest first with duplicate records merged and the action that set the stage marked, committee activity, and a link to the bill on Congress.gov. A bill that isn't stored yet is a 404 that links to Congress.gov. Vote pages link to their bill and its stage, and say when the roll call record and Congress.gov's actions name different measures (`votes.bill_link = 'disagree'`).

The pages read with the tags the sync sends: `bills` and `bill:{id}` for bills, `votes` for roll calls, `members` for sponsors and cosponsors (a stub member's party appears once congress-legislators lists them). Pages render on first visit and are cached; a list with a search reads uncached, so each search doesn't add a cache entry. The plan's pre-rendering of bills with roll calls is left out, as vote pages aren't pre-rendered either. A bill's actions are read 1,000 at a time (the API's row limit) until a short page comes back. For a bill that failed, the tracker shows the chambers that passed it first, read from its actions; the list, which doesn't read actions, shows only what `status_detail` proves. Committee names are read under the bill's tags and `committees` too, so a committee load shows on cached bill pages; a code with no name yet shows as the code. Before the bills migrations are applied, a read that names a missing column shows the loading message instead of failing.

### Maintenance

Run Actions > **Sync maintenance** > **Run workflow** after a big load, or whenever the database grows faster than its data. It rewrites `raw_payloads` (`VACUUM FULL`, which locks that table while it runs; visitors never read it, and a sync waits) and `committee_members` (small; the committee pages wait for it briefly, and the rewrite applies the table's fillfactor to its existing pages) and rebuilds `member_votes`' two indexes by name (`REINDEX INDEX CONCURRENTLY`; reindexing the whole table would also rebuild its TOAST index, which a failed run can't clean up), so vote and member pages keep reading while it works. Each statement gives up after waiting 30 seconds for a lock; the log then says a long-running transaction elsewhere may be holding it (look in `pg_stat_activity`). A rebuild that fails part way has its leftover `_ccnew` indexes dropped. It also marks any run still `running` 7 hours after it started as failed, and logs the database size before and after. It uses no Congress.gov requests. Locally: `npm run sync:maintenance` with `packages/sync/.env`. The same workflow's `status` task recomputes bill status instead (see Bill status).

The sync connects to Postgres directly (not through Supabase's REST API) so a vote and all its member positions can be replaced in one transaction. The site reads with the anon key, which row-level security limits to published data. Votes that fail validation are kept but quarantined, and hidden from the site.

### Health check

`npm run health -w @cid/sync` (needs only `SUPABASE_DB_URL`) reads the database in a read-only transaction and writes a table to the run's summary page. The run fails, so GitHub sends its failed-run notification, when any of these is a problem:

| Check | A problem when |
| --- | --- |
| Latest run of each job | A job's latest run failed (the error's first line is quoted) |
| Incremental sync is recent | No incremental run succeeded (or ended `partial`) within `HEALTH_INCREMENTAL_MAX_HOURS`, default 2 |
| Bill updates are finishing | The 30-minute sync's bill window ended over 24 hours ago and still isn't read to its end (its runs end `partial`, which the check above accepts) |
| Runs stuck running | A run is still `running` 30 minutes past the runs' time limit (`SYNC_TIME_LIMIT_MINUTES`, default 330, so 6 hours) |
| Nightly sections | The latest nightly run recorded an error in its committees, member photos, party statistics, feed, law check, bill status or stage self-heal section, couldn't give a bill with actions a stage, listed laws stored at another stage than Became law, wrote committee rosters with stored names because Congress.gov's list failed, or wrote a roster that left out members who left at the changeover because congress-legislators' file still names them (`roster.endedAtChangeover` above 0 on a written roster; a roster held back for them isn't a problem) |
| Database size | Over 90% of the size limit (`SYNC_SIZE_LIMIT_MB`, default 430 MB) |
| Quarantined votes | A vote is still quarantined after its 30 nightly retries (one being retried is listed only) |
| Bills with actions but no stage | More than the nightly self-heal can fix in one night (`HEALTH_MAX_UNSTAGED_BILLS`, which defaults to `SELF_HEAL_STAGE_LIMIT`, 5,000; with the self-heal off, any). Fix with Sync maintenance, task `status`. Bills the self-heal tried and couldn't derive show under Nightly sections |

Two rows are for information only: other failed runs in the last 24 hours (a later run recovered), and new reports from the site's form. The nightly workflow runs the check after its sync, whether the sync succeeded or failed (not when the run was cancelled), while `SYNC_ENABLED` is `true`; **Sync health** runs it by hand. The thresholds are optional repository variables; `SYNC_TIME_LIMIT_MINUTES` and `SYNC_SIZE_LIMIT_MB` are the same variables the sync itself reads, so the checks move with the limits. GitHub notifies the person who started a dispatched run, if Actions notifications are on in their GitHub settings; the database timer starts the nightly with the owner's token, so that's the token's owner. For a scheduled run, per [GitHub's docs on notifications for workflow runs](https://docs.github.com/en/actions/concepts/workflows-and-actions/notifications-for-workflow-runs), notifications go to the user who created the workflow; once a different user updates the cron syntax in its `schedule`, to that user instead; and after the workflow is disabled and re-enabled, to the user who re-enabled it. Who receives them for this repository hasn't been checked. A check that runs only at the end of the nightly can't notice that the timer has stopped starting runs (for example, an expired or revoked `github_dispatch_token`): with no nightly, no health check runs and no failure email goes out. The site's own freshness stamps show it, and `net._http_response` shows GitHub's replies (204 means a run started).

### The new Congress (January 2027)

A new session starts on January 3 (the 120th Congress in 2027, its second session in 2028). For 7 days after that, the incremental and nightly syncs read both the outgoing and the incoming session in each chamber: the House from both years' `evs/{year}/` folders, the Senate from both sessions' vote menus. Which session a vote belongs to comes from its file, not the clock, so a late vote of the old session still lands in the old session. The site's votes list switches its default to the new Congress at midnight UTC on January 3 and has a Congress selector (`/votes?congress=119`).

- **Empty new folders are normal.** Before a session's first vote, senate.gov answers with a 404 or an HTML page and the Clerk with an "Error sanitizing file" page. Those mean "no votes yet" (the run summary lists them under `empty_indexes`). Server errors and timeouts still count as failures, and so does a Senate menu that's missing or unreadable for a session that already has stored votes. If senate.gov blocks the sync (403 after the backoff), the rest of that run leaves senate.gov alone.
- **New members.** A vote naming someone not yet in congress-legislators is quarantined, not guessed at. During the 7-day overlap the incremental refreshes the current-members file at most every 3 hours, only while such votes exist, and then retries them, even when another source failed earlier in the run. Nightly retries any quarantined vote once members have changed since it was last tried, up to 30 times per vote (`votes.quarantine_retries`; the overlap week's retries don't count). After that it's reset by hand: `update votes set quarantine_retries = 0 where id = '...'`.
- **Speaker election.** It's stored as an election: each member's choice in `election_votes` and the Clerk's totals by candidate in `votes.official_totals`. The vote page shows each candidate's total and party breakdown; it's left out of party statistics. The 2025 election (`h-119-1-2`), quarantined until now, is published by the next nightly run.
- **Skipped roll numbers.** Missing or failing files followed by later ones are listed in the run summary (`skipped_files`) rather than ending the walk, and asked for again. For a week after the vote just above it, a gap is re-requested every run (the newest 20 per year folder; the nightly run asks for all of them) and a server error on it makes the run partial. After that it's given up: only the Sunday nightly run asks for it again, and if it's still missing it isn't listed and doesn't make the run partial. A finished year is read until 10 numbers in a row are missing.
- **ID conflicts.** A Clerk file that claims a roll call ID already stored from another file is refused, and the run ends partial. The refusal is kept in `sync_runs.summary.house_conflicts`, and later runs skip that file instead of refusing it again every run. After fixing the stored vote by hand, delete those runs' `house_conflicts` entries so the file is read again.
- **Nightly cross-check** runs per session, so one session's error doesn't stop the others being checked. A session with nothing stored isn't asked for. If Congress.gov answers 404 for a session's listing, that counts as "not listed yet" only when it has never listed any of the session's votes (a new session). Otherwise nothing is written and the run fails, so a Congress.gov outage can't clear stored checks or publish votes held back because Congress.gov disagreed.
- **Before the changeover**, run Actions > **Sync check** (around December 30): it also probes the next session's Senate menu and the Clerk's next-year roll 1, report only.

### Activity feed

The home page (`/`) reads `activity_feed`, a materialized view (`supabase/migrations/20261208000000_activity_feed.sql`) with one row per published roll call, one per bill at a stage from "Reported by committee" on (the stage it's at now, on the day it got there), and one count of new bills per chamber and day. Headlines are built in SQL from stored fields. Only each bill's current stage is stored, so a bill has one row that moves when the bill reaches its next stage. The page shows 7 Eastern days, newest first, filterable by chamber, and pages back by the last day shown (`/?until=2026-03-05&chamber=senate`); "Older" skips to the newest earlier day with anything in it.

After any run whose cache tags show stored votes or bills changed, and after every nightly run, the sync calls `refresh_activity_feed()` (concurrent, except the first refresh of a view that was never filled) and then sends the `feed` tag. A failed refresh doesn't fail the run: the site keeps the previous feed, the log says so, and the run's `sync_runs.summary.activity_feed` is `{ "refreshed": false, "error": ... }`. Count them with `select count(*) from sync_runs where summary -> 'activity_feed' ->> 'refreshed' = 'false'`; refresh by hand with `select * from refresh_activity_feed()`. A Congress's feed is about 5,000 rows and 2 MB.

Materialized views can't have row-level security, so the view itself leaves out unpublished votes and holds only public columns; visitors may select from it and nothing else. Supabase's database linter lists it as a materialized view exposed to the API, which is intended.

### Party statistics

Four materialized views (`supabase/migrations/20261209000000_party_stats.sql`) hold the figures the party and member pages show. They count published roll calls only, never Speaker elections, and group members by `member_votes.caucus_at_vote` (an independent counts with the party they caucus with; one with no caucus on record is their own group and gets no unity score). Every row carries `nomination`, so pages can leave nomination votes out by default and add them back.

- `vote_party_sides`: one row per roll call with each party's yea, nay, present and not-voting counts, each party's side (the one more of its members chose; none on a tie), and `alignment`: `party_unity` (the sides are opposite), `bipartisan` (the same) or `neither` (a party has no side).
- `member_unity`: per member, chamber, Congress, caucus and nomination flag, their yeas and nays with and against their party's side on party unity votes; present and not voting on those votes are counted apart. A member who changed caucus has a row for each.
- `party_defections`: each yea or nay against the member's own party's side on a party unity vote.
- `member_missed_votes`: per member, chamber and Congress, the roll calls the record lists them on and how many they didn't vote in. `coverage` is `every_roll_call` for nearly everyone, `some_roll_calls` for delegates and the Resident Commissioner (listed only on the roll calls they may vote in; known by their seat in `terms`, DC, PR, GU, VI, AS or MP, as `delegate_seat`), and `only_when_voting` for the Speaker, whom the House record lists only when voting, so there is no missed-vote rate to show. The Speaker is found from the record, not by name: a member of a state's seat left off some roll calls in their span and never listed as Not Voting. Roll calls are put in order by time, then session and roll number (`vote_party_sides.roll_order`), since two can share a minute.

`party_vote_summary` and `party_unity_totals` are plain views over them for the parties page.

A fifth, `member_similarity` (`supabase/migrations/20261219050000_member_similarity.sql`), is the member page's "Who they vote with": for each member, chamber, Congress and nomination flag (`true` = nomination votes counted), the 5 members of the same chamber they voted the same way as most often (`list = 'most'`) and least often (`'least'`), on roll calls where both voted yea or nay, among those sharing at least 50 such votes. It's worked out with bit strings (`vote_bits()`, one bit per roll call), so all House pairs take about a second; it's about 11,000 rows and 1.5 MB a Congress.

After any run whose cache tags show stored votes changed, and after every nightly run, the sync calls `refresh_party_stats()` (all five views in one transaction, concurrent except the first refresh of a view that was never filled) and then sends the `party-stats` tag. A failed refresh is handled like the feed's: the site keeps the previous figures and the run's `sync_runs.summary.party_stats` is `{ "refreshed": false, "error": ... }`. Refresh by hand with `select * from refresh_party_stats()`. The views take under 3 MB a Congress; `supabase/checks/party_stats.sql` has data checks to run by hand once they're filled. Visitors may select from them and nothing else.

### Vote tags

`supabase/migrations/20261213000000_vote_tags.sql` adds `vote_tags`, a plain view with one row per published yea-or-nay roll call and a boolean per tag: `close`, `party_line`, `bipartisan`, `lopsided`, `majority_lost` and `tie_breaker`, with the figures behind them (`switch_to_flip`, the fewest members switching sides that would change the result, and `crossovers`, Democrats* and Republicans who voted against their party's side). A vote is close when `switch_to_flip` is within the chamber's margin and at least that many members crossed party lines. The /votes list filters by one tag (`?tag=close`) and highlights close votes; vote pages show their tags and why a close vote is close; /methodology states the definitions with the current margins.

The margins live in `vote_tag_settings` (one row) and visitors can read them. To change them, run SQL against the database (the SQL editor in Supabase, or `psql "$SUPABASE_DB_URL"`):

```sql
update vote_tag_settings
set close_max_switch_house = 10, close_max_switch_senate = 3, lopsided_share = 0.9, updated_at = now()
where id = 1;
```

The view reads the settings on every query, so nothing needs refreshing; the site shows the change within its cache time (an hour) or after the next sync that stores votes. The view is built on `vote_party_sides`, so tags follow the party statistics refresh. `supabase/tests/vote_tags.sql` checks the definitions on built roll calls.

### Committees

Phase 4's data layer (`supabase/migrations/20261210000000_committees.sql`, `packages/sync/src/committees/`). Codes are Congress.gov's `systemCode`, as `bill_committees` stores them: four letters and two digits (`hsju00`, `hsag03`). Most full committees end in `00` and most subcommittees share their committee's first four letters, but not all (`hlqj00` is a select subcommittee under `hsju00`, `hzgo34` a task force under `hsgo00`), so a committee's parent comes from the sources, never from its code. congress-legislators' IDs map to them by lower case plus `00`, or plus the subcommittee's ID (`HSAG` + `03` is `hsag03`), except two House select bodies Congress.gov codes `hl`: `HSZS` is `hlzs00` and `HSQJ` is `hlqj00` (`LEGISLATORS_PREFIX_ALIASES`). On the files of Dec 2, 2026 every congress-legislators committee, subcommittee and roster maps to a code Congress.gov lists, and so do all 69 codes in `bill_committees`.

- `committees`: one row per code, the current record (chamber, name, parent, website, type, jurisdiction, `is_current`).
- `committee_congresses`: per Congress and code, the name, type and parent in that Congress, and `name_source`. Congress.gov's name comes first; congress-legislators' formal name fills a code Congress.gov's list for that Congress lacks, and only for a Congress whose roster has been accepted (below). A committee renamed in a new Congress keeps its old name on the old Congress's bills.
- `committee_members`: per Congress, committee and member, one row per stint: side (the roster's majority or minority, not the member's party), rank, title as last seen (normalized: `chair` for Chairman, Chairwoman or Chair; `vice_chair`; `co_chair`; `ranking_member`; `ex_officio`), and `first_seen`/`last_seen`, the first and last days the sync saw it. congress-legislators' membership file is a snapshot with no dates, so these are when the site saw a change (within a day), not when the House or Senate made it, and nothing is known from before a Congress's first snapshot. A member who leaves keeps the last day they were seen; one who comes back gets a new stint. A stint is still running when its `last_seen` is the Congress's latest `committee_snapshots.read_on` (the site counts "on or after", since it reads the snapshots and the stints separately, and puts that day in each stints read's address so a cached read can't be older than it), so a night whose read failed changes nothing.
  The table keeps 30% of each page free (`fillfactor = 70`, `supabase/migrations/20261212000000_committee_members_fillfactor.sql`) so the nightly `last_seen` updates can stay on the same page (HOT updates: no new index entries, no dead index rows). Run Sync maintenance once after that migration so existing pages are rewritten with it; a week later, `n_tup_hot_upd` against `n_tup_upd` in `pg_stat_user_tables` shows how many updates were HOT.
- `committee_snapshots`: one row per Congress and day a roster was written (counts and the file's sha256).
- `committee_bill_counts`: a plain view, per Congress and code, of distinct bills by activity and how far the referred bills got (from `bills.status_stage`). A full committee's counts are for its own code only.
- `committee_unstaged_referrals` (`supabase/migrations/20261211000000_committee_unstaged_referrals.sql`): a plain view, per Congress and code, of referred bills with no `status_stage` yet. The committee page leaves them out of the funnel's shares and says how many there are. It's a view of its own so the committees migration stays safe to re-run.

The nightly run does this right after members load: it reads the two congress-legislators files and Congress.gov's `/committee/{congress}/{house,senate,joint}` (about 6 requests; a chamber Congress.gov doesn't list yet answers 404 and is skipped, listed in the summary's `notListed`). A list's pages can come back short of the page size with more to come, and `pagination.count` can disagree with what's listed (Dec 2, 2026: House 136 listed against a count of 137, the second page repeating Rules; Senate 91 against 92), so each chamber is paged by offset until a page is empty or adds nothing new; a count that differs is recorded in the summary (`countMismatches`), not treated as an error. Subcommittees Congress.gov only nests under their committee are kept too. Everything is then written in one transaction. A committee neither source lists that night is marked as no longer current (`is_current` false, listed in the summary's `noLongerCurrent`), but only in a chamber whose Congress.gov list was read that night: a chamber Congress.gov doesn't list yet (a new Congress in January) keeps its committees as they were until its list appears, so congress-legislators' file alone never ends a committee. Roster entries naming a member `members` doesn't hold (or holds only as a stub), a committee neither list has, or a member with no term covering the day are left out and counted in `sync_runs.summary.committees`, with the codes only one source lists. A failure is recorded there as `{ "error": ... }`, nothing is written, and the rest of the night goes on; only a clean stop (budget, time) ends the run. The exception is Congress.gov's lists: when one fails (an error, a page of the wrong shape, or a 404 for a chamber whose names for the Congress are already stored, which means the list failed, not that the chamber has no committees), the roster is still written from congress-legislators, with the names already stored for the Congress for committees still current (congress-legislators' names for codes not stored yet; a committee that has ended isn't brought back), no committee is marked as no longer current, and the summary records `congressGovError` and `namesFrom: "stored"`; the health check reports it, and the next night takes Congress.gov's names again. Congress.gov's names are cleaned of a doubled last word (its Senate list names `ssev10` "... Safety Subcommittee Subcommittee"). Cache tags: `committees` whenever a roster snapshot is written (even on a night when nothing changed, since the snapshot day and every running stint's `last_seen` move forward and the committee pages read both) or anything changed, `committee:{code}` for each committee whose record, name or roster changed, `member:{id}` for each member whose assignments changed (past 1,000 tags, `members`). Nothing runs in the 30-minute sync.

**A new Congress.** The membership file keeps listing the old Congress's rosters for weeks after January 3. The last night before January 3 closes the old Congress's stints. From January 3 a Congress's first roster is held back while the file names a member whose latest term ended that January 3: someone who left with the old Congress, which is what a stale file looks like (the summary says `roster_not_published` and lists them as `endedAtChangeoverIds`); until then the new Congress has names from Congress.gov but no members. A member not serving for another reason (a death, a resignation, records not caught up) doesn't hold it back; they're left out and counted, as on any night. On March 1 of the Congress's first year the hold ends: the roster is written without the members who left, the summary's `roster.warning` says `gate_cutoff_passed`, and the health check reports it, since it means congress-legislators still hadn't published the new rosters. The check goes on reporting it every night that a roster is written without such members (`roster.endedAtChangeover` above 0), until the file drops them. The same check holds a first-ever load in a Congress's first 90 days (and ends on the same March 1).

The parsers (`src/committees/parse.ts`) were written against the probe's files of Dec 2, 2026, saved byte for byte in `packages/sync/test/fixtures/committees/` (its README says what each shows). After the first load, run `supabase/checks/committees.sql`.

## Member photos

Each member's photo is their Congress.gov profile photo, shown on the member page and in the members list from Congress.gov's own address (`www.congress.gov/img/member/...`, about 10 KB at 200 pixels wide), so the database holds only the link (`members.depiction_url`) and Congress.gov's credit line for it as plain text (`members.depiction_credit`, migration `20261218000000_member_photos.sql`). The nightly job reads `/member/congress/{current Congress}` right after committees (`packages/sync/src/member-photos.ts`, about 3 requests, `sync_runs.summary.member_photos`), keeps only https links on congress.gov under `/img/member/`, strips any HTML from the credit, and writes only rows whose link or credit changed. A member the list doesn't name, or names without a photo, keeps what's stored, and a 404 for a new Congress (January) is noted, not an error. On Dec 7, 2026 all 556 members of the 119th had a photo; 5 had no credit, and the page then credits Congress.gov. Without a link, or if the image fails to load, the member's initials show in its place. The page credits each photo as Congress.gov does ("Image courtesy of the Member", "Official U.S. Senate Photo", ...); Congress.gov states no other reuse terms for them that we found.

## Things to know

- **Scheduled workflows pause after 60 days without repository activity** in a public repo. Only the backfill still has a GitHub schedule; the database timer's starts aren't affected. GitHub emails a warning first; any commit or re-enabling the workflow restarts them.
- **Checking the sync from outside.** `/api/health` returns each sync job's latest and latest successful run (public columns only) and answers 503 when no incremental run has succeeded within `STALE_AFTER_HOURS` (an optional Vercel variable, default 6). The same threshold puts a "may be out of date" notice on every page, decided in the visitor's browser so it also shows on cached pages, and `/data#status` lists the runs.
- **Search and link-preview metadata.** Every page has a description, Open Graph and Twitter tags with one site-wide image (`app/opengraph-image.tsx`), and a canonical URL on the site's own address: `SITE_URL` when set (an optional Vercel variable, for after a custom domain is added), else Vercel's production domain, else `https://congress-in-data.vercel.app`. A page with any query string (a filter, a sort, a later page, another Congress) is `noindex, follow` with no canonical, and preview deployments are `noindex, nofollow` throughout, both read from Vercel's `VERCEL_ENV`. The home page carries `WebSite` structured data, detail pages a `BreadcrumbList`, and member pages a `Person` linked to the Biographical Directory. Nothing here submits the site anywhere.
- **Sitemap and robots.txt.** `app/sitemap.ts` serves split sitemaps at `/sitemap/{id}.xml`: `pages`, `members` (everyone with a term in a Congress the site holds), `committees`, and `votes-{congress}` and `bills-{congress}` for each Congress held (a new Congress adds its two files on January 3). Bills are dated by their latest action and votes by the roll call; member and committee entries carry no date, since their `updated_at` is rewritten every night. The files read only ids and dates, through the same cached client as the pages, under the `members`, `committees`, `votes` and `bills` tags, so a file is re-read only after the sync changes its tag or after an hour, and only when something requests it. In production `robots.txt` allows everything but `/api/` and lists each file (Next.js makes no sitemap index for split sitemaps); preview deployments disallow everything. The files are rendered on request, not at deploy time, so a deploy doesn't need the database to answer; their reads still come from the cache. Nothing pings a search engine or submits the sitemap; adding it to Search Console is the owner's step.
- **Supabase free projects pause after a week of low activity.** Syncs every 30 minutes should count as activity.
- **Vercel Hobby is for non-commercial use.** No ads, paid features or donations while on it.

## Licence

The code in this repository is under the MIT License (see `LICENSE`). The licence covers the code only: the data the site shows comes from the sources listed above, under whatever terms their publishers set. The table above and the site's `/data` page say what we found: CC0 for the two unitedstates projects; no stated terms for the Clerk's and senate.gov's files; and for Congress.gov no licence for its data, though its API links to the Library of Congress's general legal notices.

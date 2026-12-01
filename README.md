# congress-in-data

A public site that shows what the US House and Senate do: every roll call, every bill's progress, and how each party and member votes. Every number traces back to an official record.

A scheduled TypeScript job copies data from Congress.gov, the House Clerk, senate.gov and congress-legislators into Supabase Postgres. A pre-rendered Next.js site on Vercel reads only from that copy. Everything runs on free tiers.

**Status:** Phase 1. Members and every House and Senate roll call of the 119th Congress, with the votes list, vote pages and member pages. Bills, committees and party statistics come next.

## Layout

```
apps/web/                 Next.js App Router site (deployed to Vercel)
  app/                    Routes: /, /votes, /bills, /members, /parties, /committees, ...
  app/api/revalidate/     Secret-protected endpoint the sync job calls after a run
  app/api/report/         "Report a problem" form: Turnstile check, then a server-side insert
  lib/supabase.ts         Read-only Supabase client (publishable/anon key + row-level security)
packages/sync/            Sync job (run by GitHub Actions)
  openapi/                Congress.gov OpenAPI spec (committed copy)
  src/congress-gov/       Typed API client; schema.ts is generated, don't edit it
  src/sources/            House Clerk XML, senate.gov XML, congress-legislators
  src/jobs/               incremental, nightly, backfill, check
supabase/migrations/      Database schema (SQL, applied in filename order)
.github/workflows/        CI, sync schedules, migrations
```

## Data sources

| Data | Source | Notes |
| --- | --- | --- |
| House roll calls | Clerk of the House XML (`clerk.house.gov/evs/{year}/roll{NNN}.xml`) | Every vote, including non-legislative ones. Cross-checked nightly against Congress.gov `/house-vote`. |
| Senate roll calls | senate.gov XML (`/legislative/LIS/roll_call_votes/...`) | Congress.gov has no Senate vote endpoint. senate.gov returned 403 after ~47 requests at one a second (Dec 1, 2026), so the sync asks for one file every 3 seconds and backs off on 403. |
| Bills, actions, members, committees | Congress.gov API v3 | 5,000 requests an hour per key. |
| ID crosswalk, party periods, committee membership | [unitedstates/congress-legislators](https://github.com/unitedstates/congress-legislators) | Volunteer-maintained, not official. CC0. |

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

### 5. Check the setup, then turn on the schedule

1. Go to Actions > **Sync check** > **Run workflow**. It confirms the API key works, the tables exist, and senate.gov, clerk.house.gov and congress-legislators are reachable. It spends one API request and writes nothing. It also confirms the senate.gov and House Clerk URL patterns against live files, which the build plan still lists as unverified.
2. When it passes, add a repository **variable** (Settings > Secrets and variables > Actions > Variables tab): `SYNC_ENABLED` = `true`. The incremental sync (every 30 minutes) and nightly reconcile only run while it's set.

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

Until all three are set the form says reports aren't switched on yet. Read reports in the Supabase table editor (`data_reports`) and set `status` as you triage them.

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
| Sync (incremental) | Every 30 minutes at :07 and :37 | New and corrected roll calls from both chambers; bills changed since the last run |
| Sync (nightly reconcile) | 3:17 a.m. Eastern | Members and committees from congress-legislators; House votes cross-checked against Congress.gov |
| Sync (backfill) | By hand | Phase 1: members, then every 119th Congress roll call in both chambers and the House cross-check. Re-running is safe: unchanged House files and Senate votes already published are skipped |
| Sync check | By hand | Confirms secrets and every source |
| Database migrations | On merge to `main`, or by hand | Applies new files in `supabase/migrations/` |
| CI | Every PR | Typecheck, tests, site build, generated client up to date, migrations apply on a clean Postgres |

Every run writes a row to `sync_runs`, which drives the site's "Updated" stamps and lets a backfill resume. Syncs never overlap. Congress.gov requests are capped at 4,500 per run (out of 5,000 an hour), the key goes in a header so it never shows in logs, and 429 or 5xx responses are retried with backoff. senate.gov and clerk.house.gov are fetched at about one request a second.

The sync connects to Postgres directly (not through Supabase's REST API) so a vote and all its member positions can be replaced in one transaction. The site reads with the anon key, which row-level security limits to published data. Votes that fail validation are kept but quarantined, and hidden from the site.

## Things to know

- **Scheduled workflows pause after 60 days without repository activity** in a public repo. GitHub emails a warning first; any commit or re-enabling the workflow restarts them.
- **Supabase free projects pause after a week of low activity.** Syncs every 30 minutes should count as activity.
- **Vercel Hobby is for non-commercial use.** No ads, paid features or donations while on it.

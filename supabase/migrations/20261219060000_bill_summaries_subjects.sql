-- Bill summaries and topic tags (Dec 9, 2026). Safe to re-run.
--
--   bill_summaries     the newest summary of each bill that has one, written by the Congressional
--                      Research Service (CRS) and read from Congress.gov's /summaries/{congress}
--                      listing (packages/sync/src/bills/extras.ts). Only the newest version is kept:
--                      the one with the latest action date (ties: the latest update). The text is
--                      stored as plain text, not Congress.gov's HTML: paragraphs separated by a blank
--                      line, a list item on its own line starting "• ", and a paragraph that was
--                      wholly bold (the bill's name, usually) starting "# ". The site draws it from
--                      that, so no HTML from elsewhere reaches a page. No foreign key to bills: a
--                      summary can be listed before its bill is stored, and the bill page finds it
--                      once the bill arrives.
--   bills.subjects     CRS's legislative subjects for the bill ("Higher education"), sorted, from
--                      /bill/{congress}/{type}/{number}/subjects. Null until first read; an empty
--                      array when Congress.gov lists none yet. A GIN index serves the bills list's
--                      topic filter (subjects @> '{...}').
--   bills.subjects_checked_at  when the subjects were last read; the 30-minute sync re-reads a
--                      bill's subjects when it was never read, when the bill changed on
--                      Congress.gov since (api_update_date), or, for the current Congress, two
--                      weeks after the last read, a few dozen a run (CRS adds subjects without
--                      changing the bill's updateDate, so the bill listing alone can't tell).
--   bills.subjects_failed_at  when a read of the subjects last failed (null once one succeeds); the
--                      bill waits six hours before it's tried again, so a bill that keeps failing
--                      can't hold up the rest.
--   bill_subject_counts(congress)  each subject of a Congress's bills with its number of bills,
--                      for the /bills/topics page.
--
-- bill_subjects (from the first migration: one row per bill and subject) was never filled and
-- nothing reads it; an array on bills takes about a tenth of the room, so it's dropped.
--
-- Size, measured on Congress.gov's responses on Dec 9, 2026 (119th Congress, 20,386 bills): 6,688
-- summaries of 6,495 bills, 6.0 MB of HTML for the newest versions (less as plain text, and long
-- ones are compressed); subjects about 2 to 8 per bill on average in two samples, about 26
-- characters each, so a few MB with the index.

create table if not exists bill_summaries (
  bill_id          text primary key,            -- 119-hr-1; no FK (see above)
  congress         smallint not null,
  version_code     text not null,               -- Congress.gov's versionCode ("00" introduced ...)
  action_date      date not null,
  action_desc      text,                        -- "Introduced in House", "Passed Senate" ...
  text             text not null,
  api_update_date  timestamptz not null,        -- the summary's updateDate
  fetched_at       timestamptz not null default now()
);

create index if not exists bill_summaries_congress_updated on bill_summaries (congress, api_update_date desc);

alter table bills add column if not exists subjects text[];
alter table bills add column if not exists subjects_checked_at timestamptz;
alter table bills add column if not exists subjects_failed_at timestamptz;

create index if not exists bills_subjects_gin on bills using gin (subjects);

drop table if exists bill_subjects;

create or replace function bill_subject_counts(p_congress smallint)
returns table (subject text, bills integer)
language sql stable
set search_path = public
as $$
  select s.subject, count(*)::int as bills
  from bills b, unnest(b.subjects) as s(subject)
  where b.congress = p_congress
  group by s.subject
  order by lower(s.subject), s.subject
$$;

-- Access: visitors read summaries and the counts, nothing else (Supabase grants new objects to
-- anon and authenticated by default). bills keeps its table-wide select grant, which covers the
-- new columns.
alter table bill_summaries enable row level security;
revoke all on bill_summaries from public, anon, authenticated;
grant select on bill_summaries to anon, authenticated;
drop policy if exists "public read" on bill_summaries;
create policy "public read" on bill_summaries for select to anon, authenticated using (true);

revoke all on function bill_subject_counts(smallint) from public, anon, authenticated;
grant execute on function bill_subject_counts(smallint) to anon, authenticated;

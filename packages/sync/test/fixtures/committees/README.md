# Committee fixtures

Saved by the **Probe Congress.gov bills and committees** workflow (`what: committees`) on Dec 2, 2026, run 46857708853 (files saved at 10:06 UTC; `index.json` lists each request and its status; the API key was sent as a header and isn't in any file). The run's artifact couldn't be downloaded from the dev sandbox, so a temporary workflow step printed the saved folder to the run's log as a base64 tarball, and these files were decoded from it unchanged. That step was not kept. An earlier run of the same probe (46857502888, 10:05 UTC) printed the same shape summaries. Keep them as they are: don't edit them. To refresh, run the workflow again and replace the folder. `shapes.txt` is the probe's own shape summary of the same files.

| File | Source | Shows |
| --- | --- | --- |
| `committee-119-house.json` | `/committee/119/house?limit=250&offset=0` | 136 committees and subcommittees, `pagination.count` 137, no `next` |
| `committee-119-house-offset-136.json` | same, `offset=136` | One entry, hsru00 (Rules), already on the first page |
| `committee-119-senate.json` | `/committee/119/senate?limit=250&offset=0` | 91 entries, `pagination.count` 92; sscm39, ssju27, ssga19 and ssap07 appear only nested under their committee's `subcommittees` |
| `committee-119-senate-offset-91.json` | same, `offset=91` | No entries |
| `committee-119-joint.json` | `/committee/119/joint` | 9 entries; the Joint Economic Committee three times (jjec00, jsec00, jhje00) |
| `committee-house-hsju00.json`, `committee-119-house-hsju00.json` | `/committee/house/hsju00`, `/committee/119/house/hsju00` | A committee's detail: `isCurrent`, `type`, `history[]` (names with start and end dates), `subcommittees` (past ones too) |
| `committee-house-hsju13.json` | `/committee/house/hsju13` | A subcommittee's detail, with `parent` and two names in `history` |
| `congress-legislators-committees-current.json` | congress-legislators `committees-current.json` | 49 committees (`thomas_id`, `type` house, senate or joint) with 181 subcommittees nested |
| `congress-legislators-committee-membership-current.json` | congress-legislators `committee-membership-current.json` | 230 rosters (49 committees, 181 subcommittees), 3,915 entries, 532 members |

The sync reads the three lists and the two congress-legislators files (`src/committees/parse.ts`, tested in `test/committees-parse.test.ts`). The detail files aren't read by the sync; they're kept for the committee pages (PR 13).

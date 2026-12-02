# Synthetic Congress.gov bill fixtures

**Everything in this folder is made up.** The members (Avery Example, Jordan Sample, Casey Placeholder, Riley Testcase, Quinn Newcomer and the rest, bioguide IDs `Q9000xx`), the bills (H.R. 101 "Synthetic Widgets Act", S. 202, H.J.Res. 7, H.Res. 55), the roll call numbers, committee codes such as `hsif14` and `sssy00`, and Public Law 119-901 don't describe anything real. State codes are `ZZ`, `ZY`, `ZX`, `ZW` on purpose.

They were written by hand on Dec 2, 2026 in the shape that Congress.gov API v3 documents for JSON (LibraryOfCongress/api.congress.gov `Documentation/BillEndpoint.md` and the committed OpenAPI spec), because the sandbox the bill sync was built in can't reach api.congress.gov. Field names, nesting and value formats follow the documentation's examples; where the documentation is silent, the fixture is a guess, listed below.

Replace or add to them with real responses from the **Probe Congress.gov bills** workflow (Actions > Probe Congress.gov bills > Run workflow), which saves about 20 real responses as an artifact with the key removed. Keep these synthetic files for the edge cases real data may not have handy.

| File | Endpoint | Covers |
| --- | --- | --- |
| `list-119-hr.json` | `/bill/119/hr` | A backfill list page |
| `list-updated.json` | `/bill?fromDateTime=...&toDateTime=...` | An incremental page: a 118th Congress bill to skip, `pagination.next` |
| `law-119.json` | `/law/119` | The laws listing (for PR 6's check) |
| `bill-119-hr-101*.json` | item, actions, cosponsors, committees | Became law; House and Senate roll calls recorded by two source systems; a withdrawn cosponsor; a cosponsor missing from members (stub); a subcommittee referral dated after midnight UTC; one action listed twice word for word |
| `bill-119-s-202*.json` | item, actions, committees | Vetoed, override failed; zero cosponsors (no cosponsors request) |
| `bill-119-hjres-7*.json` | item, actions, committees | No `cosponsors` container at all |
| `bill-119-hres-55*.json` | item, actions | A rule (H.Res.) whose roll call is also the vote file's bill; no committees |

## Guesses to check against real responses

- The bill list's `updateDate` is a bare date and `updateDateIncludingText` a timestamp (as in the documentation's list example); the item's `updateDate` is a timestamp.
- Actions come newest first, across pages too.
- `recordedVotes` is an array of objects with `chamber`, `congress`, `sessionNumber`, `rollNumber`.
- `sourceSystem.name` values are exactly "Senate", "House committee actions", "House floor actions", "Library of Congress".
- `isOriginalCosponsor` is a JSON boolean; a withdrawn cosponsor appears in the list with `sponsorshipWithdrawnDate`, and the list's `pagination` has `countIncludingWithdrawnCosponsors`.
- Committee activity `date` is a UTC timestamp; subcommittees are nested under their committee.
- `laws` is an array of `{ number, type }`.
- One action recorded twice word for word by the same source system: whether it happens at all.

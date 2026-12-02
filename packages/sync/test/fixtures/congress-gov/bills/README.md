# Congress.gov bill fixtures

Two folders: `real/` holds responses Congress.gov actually sent, `synthetic/` holds made-up ones for cases the real ones don't cover.

## real/

Saved by the **Probe Congress.gov bills** workflow on Dec 2, 2026 (`index.json` lists each request; the API key was sent as a header and isn't in any file). The files are byte for byte as received: don't edit them. To refresh, run the workflow again and replace the folder.

| File | Endpoint | Shows |
| --- | --- | --- |
| `bill-119-hr.json`, `bill-119-s.json`, `bill-119-hjres.json`, `bill-119-hres.json` | `/bill/119/{type}` | Listings: `updateDate` and `updateDateIncludingText` are bare dates; `pagination.count` and `next` |
| `bill-updated.json` | `/bill?fromDateTime=...&toDateTime=...` | The updated-bills listing: every Congress (these are all 117th), `next` keeps the `YYYY-MM-DDTHH:MM:SSZ` filter |
| `law-119.json` | `/law/119` | The law listing: bill entries with `laws` |
| `bill-119-hr-8552*.json` | item, actions, cosponsors, committees | Became law; suspension vote by voice; a subcommittee referral at 03:23 UTC (the evening before, in Washington); Senate actions with no source code |
| `bill-119-s-5*.json` | item, actions, cosponsors, committees | Became law; House and Senate roll calls recorded by two source systems each; 53 cosponsors; no `committees` container on the item and an empty committees list |
| `bill-119-hjres-1*.json` | item, actions, committees | Failed in the House on a roll call (2/3 required); reported by committee. Its cosponsors (2) weren't saved |
| `bill-119-hres-9*.json` | item, actions | One action listed twice word for word. Its committee list (1) wasn't saved |

## synthetic/

Made up by hand in the documented shape, with every detail checked against the real files above (Senate actions without a source code, and so on). The members (Avery Example, Jordan Sample, Casey Placeholder, Riley Testcase, Quinn Newcomer and the rest, bioguide IDs `Q9000xx`), bills, roll calls, committee codes and Public Law 119-901 are fictional; state codes are `ZZ`, `ZY`, `ZX`, `ZW` on purpose.

| File | Covers what no real file does |
| --- | --- |
| `bill-119-hr-101*.json` | A withdrawn cosponsor who signed on again (`sponsorshipWithdrawnDate`, `countIncludingWithdrawnCosponsors` above `count`); a cosponsor missing from members (stub) |
| `bill-119-s-202*.json` | A vetoed bill whose override failed (the probe saved no vetoed bill) |

Still unconfirmed on a real response: the withdrawn-cosponsor field names, and the action order across pages (no saved bill has more than 250 actions).

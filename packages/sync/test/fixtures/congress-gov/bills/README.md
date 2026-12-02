# Congress.gov bill fixtures

Two folders: `real/` holds responses Congress.gov actually sent, `synthetic/` holds made-up ones for cases the real ones don't cover.

## real/

Saved by the **Probe Congress.gov bills** workflow (since renamed **Probe Congress.gov bills and committees**; choose `bills`) on Dec 2, 2026 (`index.json` lists each request; the API key was sent as a header and isn't in any file). The files are byte for byte as received: don't edit them. To refresh, run the workflow again and replace the folder.

| File | Endpoint | Shows |
| --- | --- | --- |
| `bill-119-hr.json`, `bill-119-s.json`, `bill-119-hjres.json`, `bill-119-hres.json` | `/bill/119/{type}` | Listings: `updateDate` and `updateDateIncludingText` are bare dates; `pagination.count` and `next` |
| `bill-updated.json` | `/bill?fromDateTime=...&toDateTime=...` | The updated-bills listing: every Congress (these are all 117th), `next` keeps the `YYYY-MM-DDTHH:MM:SSZ` filter |
| `law-119.json` | `/law/119` | The law listing: bill entries with `laws` |
| `bill-119-hr-8552*.json` | item, actions, cosponsors, committees | Became law; suspension vote by voice; a subcommittee referral at 03:23 UTC (the evening before, in Washington); Senate actions with no source code |
| `bill-119-s-5*.json` | item, actions, cosponsors, committees | Became law; House and Senate roll calls recorded by two source systems each; 53 cosponsors; no `committees` container on the item and an empty committees list |
| `bill-119-hjres-1*.json` | item, actions, committees | Failed in the House on a roll call (2/3 required); reported by committee. Its cosponsors (2) weren't saved |
| `bill-119-hres-9*.json` | item, actions | One action listed twice word for word. Its committee list (1) wasn't saved |

Their derived status is held in `test/bill-status-real.test.ts`: H.R. 8552 and S. 5 Became law (signed), H.J.Res. 1 Failed (`PROV_KILL:SUSPENSIONFAILED`), H.Res. 9 Referred. Library of Congress action codes they show (source system 9): `1000` and `Intro-H` Introduced in House, `10000` Introduced in Senate, `1025` Submitted in House (a simple resolution), `5000` reported, `8000` and `9000` passed and failed in the House, `17000` passed in the Senate, `28000` presented, `36000` on both "Signed by President." and "Became Public Law", and `E30000`, `E40000` beside those two. The Library of Congress copy of a floor step sometimes drops the colon after its prefix ("Failed of passage/not agreed to in House On motion ..."), and only the chamber's own record appends Record citations such as "(text: CR H277-278)".

## synthetic/

Made up by hand in the documented shape, with every detail checked against the real files above (Senate actions without a source code, and so on). The members (Avery Example, Jordan Sample, Casey Placeholder, Riley Testcase, Quinn Newcomer and the rest, bioguide IDs `Q9000xx`), bills, roll calls, committee codes and Public Law 119-901 are fictional; state codes are `ZZ`, `ZY`, `ZX`, `ZW` on purpose.

| File | Covers what no real file does |
| --- | --- |
| `bill-119-hr-101*.json` | A withdrawn cosponsor who signed on again (`sponsorshipWithdrawnDate`, `countIncludingWithdrawnCosponsors` above `count`); a cosponsor missing from members (stub) |
| `bill-119-s-202*.json` | A vetoed bill whose override failed (the probe saved no vetoed bill) |

Still unconfirmed on a real response: the withdrawn-cosponsor field names, and the action order across pages (no saved bill has more than 250 actions).

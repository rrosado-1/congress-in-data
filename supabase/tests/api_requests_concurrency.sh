#!/usr/bin/env bash
# Many clients calling take_api_requests() at once must never be granted more than the total.
# Uses the PG* environment variables, like psql. Run by CI's migrations job after the SQL tests.
set -euo pipefail

psql -v ON_ERROR_STOP=1 -qtA -c "delete from api_requests where job like 'concurrency-%'" >/dev/null

# 8 clients, two jobs, each asking for 7 at a time, 40 times: 2,240 asked for, 300 allowed in total.
for i in $(seq 1 8); do
  job="concurrency-$((i % 2))"
  (
    for _ in $(seq 1 40); do echo "select take_api_requests('$job', 7, 1000, 300);"; done | psql -v ON_ERROR_STOP=1 -qtA >/dev/null
  ) &
done
wait

total=$(psql -v ON_ERROR_STOP=1 -qtA -c "select coalesce(sum(used), 0) from api_requests where job like 'concurrency-%'")
psql -v ON_ERROR_STOP=1 -qtA -c "delete from api_requests where job like 'concurrency-%'" >/dev/null
if [ "$total" != "300" ]; then
  echo "concurrent grants totalled $total, expected exactly 300" >&2
  exit 1
fi
echo "request ledger under concurrency: ok ($total granted)"

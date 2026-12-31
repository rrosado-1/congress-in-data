/**
 * A small in-memory stand-in for the sync's Postgres queries, enough to run the incremental job
 * end to end in a unit test (the rollover rehearsal). It answers each query shape the vote sync
 * uses by matching its text; any other query throws, so a new query can't slip past unnoticed.
 */
import { createHash } from "node:crypto";
import type { Sql } from "../src/db.js";
import type { JobContext } from "../src/jobs/context.js";
import { RequestBudget } from "../src/budget.js";
import { RunGuard } from "../src/guard.js";
import { Throttle } from "../src/http.js";

export interface FakeVote {
  id: string;
  chamber: "house" | "senate";
  congress: number;
  session: number;
  roll_number: number;
  voted_at: Date;
  source_url: string;
  status: "published" | "quarantined";
  quarantine_reason: string | null;
  kind: string;
  hash: string;
  retries: number;
  updated_at: Date;
  /** official_totals -> 'congress_gov' */
  check?: { status: string; update_date?: string } | null;
}

export interface FakeMember {
  bioguide_id: string;
  lis_id: string | null;
  /** A bill sync's stub (members.is_stub); the congress-legislators load clears it. */
  is_stub?: boolean;
}

export interface FakePeriod {
  bioguide_id: string;
  start_date: string;
  end_date: string | null;
  party: string;
  caucus: string | null;
}

export const sha = (body: string) => createHash("sha256").update(body).digest("hex");

export class FakeDb {
  votes = new Map<string, FakeVote>();
  members = new Map<string, FakeMember>();
  periods: FakePeriod[] = [];
  membersUpdatedAt = new Date(0);
  /** When earlier incremental runs refreshed members (what sync_runs.summary would show). */
  incrementalMemberRefreshes: Date[] = [];
  /** Clerk files earlier runs refused for an ID conflict (sync_runs.summary.house_conflicts). */
  houseConflicts: string[] = [];
  /** The newest cursor saved per job (sync_runs.cursor); the bill sync reads the incremental's. */
  cursors: Record<string, unknown> = {};
  /** Rows written per table, for assertions. */
  written: Record<string, unknown[]> = {};
  /** Every query's text, in order. */
  queries: string[] = [];
  private tick = 0;

  /** A monotonic "now()" so updated_at comparisons behave like the database's. */
  stamp(): Date {
    this.tick += 1;
    return new Date(Date.UTC(2030, 0, 1) + this.tick);
  }

  addVote(v: Omit<FakeVote, "hash" | "retries" | "updated_at" | "kind" | "status" | "quarantine_reason"> & Partial<FakeVote> & { body?: string }): void {
    const { body, ...rest } = v;
    this.votes.set(v.id, {
      status: "published",
      quarantine_reason: null,
      kind: "roll_call",
      retries: 0,
      updated_at: this.stamp(),
      hash: body ? sha(body) : "none",
      ...rest,
    });
  }

  private record(table: string, rows: unknown[]): void {
    (this.written[table] ??= []).push(...rows);
  }

  sql(): Sql {
    const db = this;
    const run = (text: string, values: unknown[]): unknown[] => db.answer(text, values);
    const tag = (first: unknown, ...rest: unknown[]): unknown => {
      if (Array.isArray(first) && "raw" in (first as object)) {
        const text = (first as unknown as string[]).join("?").replace(/\s+/g, " ").trim();
        db.queries.push(text);
        return Promise.resolve().then(() => run(text, rest));
      }
      // sql(rows, ...columns): the bulk-insert helper.
      return { __rows: first, columns: rest };
    };
    const sql = tag as unknown as Sql & Record<string, unknown>;
    (sql as Record<string, unknown>).json = (value: unknown) => value;
    (sql as Record<string, unknown>).begin = async (fn: (tx: Sql) => Promise<unknown>) => fn(sql);
    return sql;
  }

  private sessionKeys(values: unknown[]): Set<number> {
    const keys = values.find((v) => Array.isArray(v)) as number[] | undefined;
    return new Set(keys ?? []);
  }

  answer(text: string, values: unknown[]): unknown[] {
    const votes = [...this.votes.values()];
    const q = (re: RegExp) => re.test(text);

    if (q(/^select count\(\*\)::int as n from members where not is_stub$/)) return [{ n: [...this.members.values()].filter((m) => !m.is_stub).length }];
    if (q(/^select bioguide_id, lis_id from members where not is_stub$/)) return [...this.members.values()].filter((m) => !m.is_stub);
    if (q(/from party_periods$/)) return this.periods;

    if (q(/^select roll_number, voted_at from votes where chamber = 'house' and starts_with\(source_url, \?\)$/)) {
      return votes
        .filter((v) => v.chamber === "house" && v.source_url.startsWith(values[0] as string))
        .map((v) => ({ roll_number: v.roll_number, voted_at: v.voted_at }));
    }
    if (q(/^select roll_number from votes where chamber = \? and congress = \? and session = \? and status = 'published'$/)) {
      return votes
        .filter((v) => v.chamber === values[0] && v.congress === values[1] && v.session === values[2] && v.status === "published")
        .map((v) => ({ roll_number: v.roll_number }));
    }
    if (q(/^select max\(voted_at\) as at from votes where chamber = 'senate' and congress = \? and session = \?$/)) {
      const mine = votes.filter((v) => v.chamber === "senate" && v.congress === values[0] && v.session === values[1]);
      return [{ at: mine.length ? new Date(Math.max(...mine.map((v) => v.voted_at.getTime()))) : null }];
    }

    if (q(/^select distinct jsonb_array_elements_text\(summary -> 'house_conflicts'\) as url from sync_runs/)) {
      return [...new Set(this.houseConflicts)].map((url) => ({ url }));
    }

    // storeVote
    if (q(/^select coalesce\(r\.hash/)) {
      const v = this.votes.get(values[1] as string);
      return v ? [{ hash: v.hash, check: null, status: v.status, source_url: v.source_url }] : [];
    }
    if (q(/^insert into votes \(/)) {
      const [id, chamber, congress, session, roll, votedAt] = values as [string, "house" | "senate", number, number, number, Date];
      const status = values[15] as FakeVote["status"];
      const reason = values[16] as string | null;
      const url = values[17] as string;
      const kind = values[19] as string;
      const force = values[20] as boolean;
      const before = this.votes.get(id);
      const officialTotals = values[14] as { source_hash: string };
      this.votes.set(id, {
        id, chamber, congress, session, roll_number: roll, voted_at: votedAt, source_url: url, status, quarantine_reason: reason, kind,
        hash: officialTotals.source_hash, retries: force && before ? before.retries : 0, updated_at: this.stamp(),
      });
      this.record("votes", [{ id, status, kind, reason }]);
      return [];
    }
    if (q(/^insert into (member_votes|election_votes|raw_payloads|terms|party_periods|members) /)) {
      const table = text.split(" ")[2]!;
      const helper = values.find((v) => v && typeof v === "object" && "__rows" in (v as object)) as { __rows: unknown[] } | undefined;
      const rows = helper ? helper.__rows : [{}];
      this.record(table, rows);
      if (table === "members") {
        for (const m of rows as FakeMember[]) this.members.set(m.bioguide_id, { bioguide_id: m.bioguide_id, lis_id: m.lis_id, is_stub: false });
        this.membersUpdatedAt = this.stamp();
      }
      if (table === "party_periods") this.periods.push(...(rows as FakePeriod[]));
      return [];
    }
    if (q(/^delete from (member_votes|election_votes) where vote_id = \?$/)) return [];
    if (q(/^delete from (terms|party_periods) where bioguide_id = any\(\?\)$/)) {
      const ids = new Set(values[0] as string[]);
      if (text.includes("party_periods")) this.periods = this.periods.filter((p) => !ids.has(p.bioguide_id));
      return [];
    }

    // House cross-check.
    if (q(/^select id, roll_number, official_totals -> 'congress_gov' as check, quarantine_reason as reason, kind from votes where chamber = 'house' and congress = \? and session = \? order by roll_number$/)) {
      return votes
        .filter((v) => v.chamber === "house" && v.congress === values[0] && v.session === values[1])
        .sort((a, b) => a.roll_number - b.roll_number)
        .map((v) => ({ id: v.id, roll_number: v.roll_number, check: v.check ?? null, reason: v.quarantine_reason, kind: v.kind }));
    }
    if (q(/^select quarantine_reason as reason from votes where id = \? for update$/)) {
      const v = this.votes.get(values[0] as string);
      return v ? [{ reason: v.quarantine_reason }] : [];
    }
    if (q(/^update votes set official_totals = jsonb_set\(/)) {
      const [check, status, reason, id] = values as [FakeVote["check"], FakeVote["status"], string | null, string];
      const v = this.votes.get(id)!;
      Object.assign(v, { check, status, quarantine_reason: reason, updated_at: this.stamp() });
      this.record("cross_checks", [{ id, check }]);
      return [];
    }
    if (q(/^delete from raw_payloads r /)) return [];

    // Quarantine retries and member refreshes.
    if (q(/^select count\(\*\)::int as n from votes where status = 'quarantined' and \(congress \* 10 \+ session\) = any\(\?::int\[\]\)/)) {
      const keys = this.sessionKeys(values);
      const like = String(values[2]).replace(/%/g, "");
      return [{ n: votes.filter((v) => v.status === "quarantined" && keys.has(v.congress * 10 + v.session) && v.retries < (values[1] as number) && (v.quarantine_reason ?? "").includes(like)).length }];
    }
    if (q(/^select count\(\*\)::int as n from sync_runs where job = 'incremental' and summary ->> 'members_refreshed' is not null and started_at > \?$/)) {
      return [{ n: this.incrementalMemberRefreshes.filter((at) => at > (values[0] as Date)).length }];
    }
    if (q(/^select v\.id, v\.source_url from votes v where v\.status = 'quarantined'/)) {
      const [max, all, keys, anyChamber, limit] = values as [number, boolean, number[], boolean, number];
      return votes
        .filter((v) => v.status === "quarantined" && !(v.quarantine_reason ?? "").startsWith("Congress.gov disagrees") && v.retries < max)
        .filter((v) => v.updated_at < this.membersUpdatedAt)
        .filter((v) => all || keys.includes(v.congress * 10 + v.session))
        .filter((v) => anyChamber || v.chamber === "house")
        .sort((a, b) => b.voted_at.getTime() - a.voted_at.getTime())
        .slice(0, limit)
        .map((v) => ({ id: v.id, source_url: v.source_url }));
    }
    if (q(/^update votes set quarantine_retries = quarantine_retries \+ 1/)) {
      const out: { id: string; retries: number }[] = [];
      for (const id of values[0] as string[]) {
        const v = this.votes.get(id);
        if (v && v.status === "quarantined") {
          v.retries += 1;
          out.push({ id, retries: v.retries });
        }
      }
      return out;
    }
    // Bills (Phase 2): the rollover rehearsal lists no bills, so these only need to answer.
    if (q(/^select cursor from sync_runs where job = \? and cursor is not null order by started_at desc limit 1$/)) {
      const cursor = this.cursors[values[0] as string];
      return cursor === undefined ? [] : [{ cursor }];
    }
    if (q(/^select exists \(select 1 from bills where congress = \?\) as stored$/)) return [{ stored: false }];
    if (q(/^select id, api_update_date, fetched_at from bills where id = any\(\?::text\[\]\)$/)) return [];
    if (q(/^select vote_id, bill_id, previous_bill_id from reconcile_vote_bills\(\)$/)) return [];
    if (q(/^select count\(\*\) filter \(where v\.bill_link = 'disagree'\)/)) return [{ disagree: 0, disagree_ids: null, unstored_bills: 0 }];
    if (q(/^select distinct c\.vote_id from bill_actions a/)) return [];
    // Summaries and subjects (Dec 9, 2026): none stored, none due.
    if (q(/^select max\(api_update_date\) as newest from bill_summaries where congress = \?$/)) return [{ newest: null }];
    if (q(/^select id from bills where congress >= \? and \(subjects_failed_at is null/)) return [];
    throw new Error(`fake db: unexpected query: ${text}`);
  }
}

/** Congress.gov's bill listing with nothing in it: the answer to any /bill/{congress}?fromDateTime=... (or /bill?...) not listed. */
export const EMPTY_BILL_LISTING = JSON.stringify({ bills: [], pagination: { count: 0 } });
/** Congress.gov's summaries listing with nothing in it: the answer to any /summaries/{congress}?... not listed. */
export const EMPTY_SUMMARY_LISTING = JSON.stringify({ summaries: [], pagination: { count: 0 } });

/**
 * A fake web: URL -> response. Anything not listed is a 404, except Congress.gov's updated-bills
 * listing (the 30-minute sync's bill step), which answers with no bills, and its summaries
 * listing, which answers with no summaries. Every request is logged.
 */
export class FakeWeb {
  readonly requested: string[] = [];
  constructor(readonly pages: Record<string, { status?: number; body: string } | string> = {}) {}

  readonly fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    this.requested.push(url);
    const page =
      this.pages[url] ??
      (/^https:\/\/api\.congress\.gov\/v3\/bill(\/\d+)?\?/.test(url)
        ? EMPTY_BILL_LISTING
        : /^https:\/\/api\.congress\.gov\/v3\/summaries\/\d+\?/.test(url)
          ? EMPTY_SUMMARY_LISTING
          : undefined);
    if (page === undefined) return new Response("Not Found", { status: 404 });
    const { status = 200, body } = typeof page === "string" ? { body: page } : page;
    return new Response(body, { status });
  }) as typeof fetch;
}

export function fakeContext(db: FakeDb, web: FakeWeb, now: Date): JobContext {
  return {
    env: { congressGovApiKey: "x", databaseUrl: "x", contactUrl: "https://example.org" },
    sql: db.sql(),
    budget: new RequestBudget(10),
    congressGov: {} as JobContext["congressGov"],
    guard: new RunGuard({ sizeBytes: async () => 0, sizeLimitBytes: 1 }),
    xmlThrottle: new Throttle(0),
    senateThrottle: new Throttle(0),
    changedTags: new Set(),
    fetchFailures: [],
    summary: {},
    now: () => now,
    fetchImpl: web.fetch,
    sleep: async () => {},
  };
}

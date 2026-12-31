/**
 * Test doubles for the bill sync: an in-memory stand-in for the bill tables (answering each query
 * the bill store and linker send, by its text, like fake-db.ts), and a fake Congress.gov that
 * answers by path. Any other query or path fails loudly.
 */
import { readFileSync } from "node:fs";
import type { Sql } from "../src/db.js";
import type { JobContext } from "../src/jobs/context.js";
import { RequestBudget } from "../src/budget.js";
import { RunGuard } from "../src/guard.js";
import { Throttle } from "../src/http.js";

/** A bill fixture by path under fixtures/congress-gov/bills/, e.g. "real/bill-119-s-5-actions". */
export const billFixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/congress-gov/bills/${name}.json`, import.meta.url), "utf8"));

/** Saved real bills: [type, number]. */
export const REAL_BILLS = [
  ["hr", 8552],
  ["s", 5],
  ["hjres", 1],
  ["hres", 9],
] as const;

export interface FakeBillRow {
  id: string;
  congress: number;
  bill_type: string;
  number: number;
  title: string | null;
  sponsor_id: string | null;
  laws: string;
  cosponsor_count: number;
  origin_chamber: string | null;
  api_update_date: Date | null;
  fetched_at: Date | null;
  /** The derived status (PR 6); status_date as yyyy-mm-dd, status_unmapped as the text[] literal sent. */
  status_stage: string | null;
  status_date: string | null;
  status_detail: string | null;
  status_seq: number | null;
  status_unmapped: string | null;
  /** Set on every store (storeBill's updated_at = now()), as the text the recompute reads back. */
  updated_at: string;
}

/** Parses the store's quoted text[] literal back to strings. */
export function fromPgTextArray(literal: string | null): string[] | null {
  if (literal === null) return null;
  const inner = literal.slice(1, -1);
  if (inner === "") return [];
  return [...inner.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
}

type Row = Record<string, unknown>;

export class FakeBillsDb {
  bills = new Map<string, FakeBillRow>();
  actions = new Map<string, Row[]>();
  cosponsors = new Map<string, Row[]>();
  committees = new Map<string, Row[]>();
  /** Real members (from congress-legislators). */
  members = new Set<string>();
  /** Stub rows the store added. */
  stubs = new Map<string, Row>();
  /** Stored roll calls: vote ID -> votes.result. */
  votes = new Map<string, string | null>();
  /** What reconcile_vote_bills() returns on its next call. */
  reconcile: { vote_id: string; bill_id: string | null; previous_bill_id: string | null }[] = [];
  linkCounts = { disagree: 0, disagree_ids: null as string[] | null, unstored_bills: 0 };
  missingVotes: string[] = [];
  /** The newest saved cursor per job. */
  cursors: Record<string, unknown> = {};
  /** Throw on a query whose text matches (a database refusing a row). */
  failOn: ((text: string, values: unknown[]) => boolean) | null = null;
  queries: string[] = [];
  transactions = 0;
  /** Batched status updates from the recompute. */
  statusBatches = 0;
  /** Transaction options passed to sql.begin (e.g. "isolation level repeatable read read only"). */
  beginOptions: (string | null)[] = [];
  /** Awaited before a query is answered: lets a test run something between two queries. */
  beforeAnswer: ((text: string) => Promise<void>) | null = null;
  /** Each store moves the clock, so every store gets its own updated_at. */
  private storeClock = Date.parse("2026-12-02T00:00:00Z");

  /** No stage, and at least one stored action: what the self-heal looks for. */
  unstaged(id: string): boolean {
    return this.bills.get(id)?.status_stage == null && (this.actions.get(id) ?? []).length > 0;
  }

  sql(): Sql {
    const db = this;
    const tag = (first: unknown, ...rest: unknown[]): unknown => {
      if (Array.isArray(first) && "raw" in (first as object)) {
        const text = (first as unknown as string[]).join("?").replace(/\s+/g, " ").trim();
        db.queries.push(text);
        return Promise.resolve().then(async () => {
          await db.beforeAnswer?.(text);
          return db.answer(text, rest);
        });
      }
      return { __rows: first, columns: rest };
    };
    const sql = tag as unknown as Sql;
    const extra = sql as unknown as Record<string, unknown>;
    extra.json = (value: unknown) => value;
    extra.begin = async (...args: unknown[]) => {
      const fn = args[args.length - 1] as (tx: Sql) => Promise<unknown>;
      db.beginOptions.push(args.length > 1 ? (args[0] as string) : null);
      // Roll back on error, like a transaction.
      const snapshot = db.snapshot();
      db.transactions += 1;
      try {
        return await fn(sql);
      } catch (error) {
        db.restore(snapshot);
        throw error;
      }
    };
    return sql;
  }

  private snapshot() {
    const copy = <T>(m: Map<string, T>) => new Map([...m].map(([k, v]) => [k, structuredClone(v)]));
    return { bills: copy(this.bills), actions: copy(this.actions), cosponsors: copy(this.cosponsors), committees: copy(this.committees), stubs: copy(this.stubs) };
  }

  private restore(s: ReturnType<FakeBillsDb["snapshot"]>) {
    Object.assign(this, s);
  }

  answer(text: string, values: unknown[]): unknown[] {
    if (this.failOn?.(text, values)) throw new Error(`fake db refused: ${text.slice(0, 60)}`);
    const q = (re: RegExp) => re.test(text);
    const helperRows = () => (values.find((v) => v && typeof v === "object" && "__rows" in (v as object)) as { __rows: Row[] }).__rows;

    if (q(/^insert into members \? on conflict \(bioguide_id\) do nothing$/)) {
      for (const r of helperRows()) {
        const id = r.bioguide_id as string;
        if (!this.members.has(id) && !this.stubs.has(id)) this.stubs.set(id, r);
      }
      return [];
    }
    if (q(/^insert into bills \(/)) {
      const [id, congress, billType, number, title, , , sponsor, , , laws, cosponsorCount, origin, apiUpdate, fetchedAt] = values as [
        string, number, string, number, string | null, unknown, unknown, string | null, unknown, unknown, string, number, string | null, string, Date,
      ];
      const before = this.bills.get(id);
      const incoming = new Date(apiUpdate);
      if (before?.api_update_date && incoming < before.api_update_date) return [];
      this.bills.set(id, {
        id, congress, bill_type: billType, number, title, sponsor_id: sponsor, laws, cosponsor_count: cosponsorCount,
        origin_chamber: origin, api_update_date: incoming, fetched_at: fetchedAt,
        status_stage: before?.status_stage ?? null, status_date: before?.status_date ?? null, status_detail: before?.status_detail ?? null,
        status_seq: before?.status_seq ?? null, status_unmapped: before?.status_unmapped ?? null,
        updated_at: new Date((this.storeClock += 1)).toISOString(),
      });
      return [{ id }];
    }
    if (q(/^select exists \(select 1 from bills where congress = \?\) as stored$/)) {
      return [{ stored: [...this.bills.values()].some((b) => b.congress === values[0]) }];
    }
    const list = /^delete from (bill_actions|bill_cosponsors|bill_committees) where bill_id = \?$/.exec(text);
    if (list) {
      this.table(list[1]!).delete(values[0] as string);
      return [];
    }
    const insert = /^insert into (bill_actions|bill_cosponsors|bill_committees) \?$/.exec(text);
    if (insert) {
      const table = this.table(insert[1]!);
      for (const r of helperRows()) {
        const id = r.bill_id as string;
        table.set(id, [...(table.get(id) ?? []), { ...r }]);
      }
      return [];
    }
    if (q(/^update bills set fetched_at = \? where id = \? and api_update_date = \?$/)) {
      const [fetchedAt, id, apiUpdate] = values as [Date, string, string];
      const b = this.bills.get(id);
      if (b && b.api_update_date?.getTime() === new Date(apiUpdate).getTime()) b.fetched_at = fetchedAt;
      return [];
    }
    if (q(/^select id, api_update_date, fetched_at from bills where id = any\(\?::text\[\]\)$/)) {
      return (values[0] as string[]).flatMap((id) => {
        const b = this.bills.get(id);
        return b ? [{ id, api_update_date: b.api_update_date, fetched_at: b.fetched_at }] : [];
      });
    }
    if (q(/^select id, result from votes where id = any\(\?::text\[\]\)$/)) {
      return (values[0] as string[]).flatMap((id) => (this.votes.has(id) ? [{ id, result: this.votes.get(id) }] : []));
    }
    if (q(/^update bills set status_stage = \?, status_date = \?, status_detail = \?, status_seq = \?, status_unmapped = \?::text\[\] where id = \?$/)) {
      const [stage, date, detail, seq, unmapped, id] = values as [string, string | null, string, number | null, string | null, string];
      const b = this.bills.get(id);
      if (b) Object.assign(b, { status_stage: stage, status_date: date, status_detail: detail, status_seq: seq, status_unmapped: unmapped });
      return [];
    }
    if (q(/^select id, bill_type, number, title, laws, status_stage, status_date::text as status_date, status_detail, status_seq, status_unmapped, updated_at::text as updated_at from bills where id > \? and \(\?::int is null or congress = \?::int\) and \(not \?::boolean or exists \(select 1 from bill_actions a where a.bill_id = bills.id and a.vote_ids is not null\)\) and \(not \?::boolean or \(status_stage is null and exists \(select 1 from bill_actions a where a.bill_id = bills.id\)\)\) order by id limit \?$/)) {
      const [after, congress, , citingVotes, unstaged, limit] = values as [string, number | null, number | null, boolean, boolean, number];
      const cites = (id: string) => (this.actions.get(id) ?? []).some((a) => a.vote_ids !== null);
      return [...this.bills.values()]
        .filter((b) => b.id > after && (congress === null || b.congress === congress) && (!citingVotes || cites(b.id)) && (!unstaged || this.unstaged(b.id)))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((b) => ({ ...b, laws: fromPgTextArray(b.laws), status_unmapped: fromPgTextArray(b.status_unmapped) }));
    }
    if (q(/^select bill_id, seq, action_date::text as action_date, text, action_code, source_system, vote_ids, committee_codes from bill_actions where bill_id = any\(\?::text\[\]\) order by bill_id, seq$/)) {
      return (values[0] as string[])
        .sort()
        .flatMap((id) => [...(this.actions.get(id) ?? [])].sort((a, b) => (a.seq as number) - (b.seq as number)))
        .map((a) => ({ ...a, vote_ids: fromPgTextArray(a.vote_ids as string | null), committee_codes: fromPgTextArray(a.committee_codes as string | null) }));
    }
    if (q(/^select count\(\*\) as n from bills b where b\.status_stage is null and exists \(select 1 from bill_actions a where a\.bill_id = b\.id\)$/)) {
      return [{ n: String([...this.bills.keys()].filter((id) => this.unstaged(id)).length) }];
    }
    if (q(/^update bills set status_stage = v\.stage, status_date = v\.date::date, status_detail = v\.detail, status_seq = v\.seq::smallint, status_unmapped = v\.unmapped::text\[\] from \(values \?\) as v \(id, stage, date, detail, seq, unmapped, updated_at\) where bills\.id = v\.id and bills\.updated_at = v\.updated_at::timestamptz returning bills\.id$/)) {
      this.statusBatches += 1;
      const written: Row[] = [];
      for (const [id, stage, date, detail, seq, unmapped, updatedAt] of helperRows() as unknown as [string, string, string | null, string, string | null, string | null, string][]) {
        const b = this.bills.get(id);
        // Only a row not stored again since it was read.
        if (!b || b.updated_at !== updatedAt) continue;
        Object.assign(b, { status_stage: stage, status_date: date, status_detail: detail, status_seq: seq === null ? null : Number(seq), status_unmapped: unmapped });
        written.push({ id });
      }
      return written;
    }
    if (q(/^select id, status_stage from bills where id = any\(\?::text\[\]\) order by id$/)) {
      return (values[0] as string[])
        .flatMap((id) => (this.bills.has(id) ? [{ id, status_stage: this.bills.get(id)!.status_stage }] : []))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
    }
    if (q(/^select count\(\*\)::int as n from bills where congress = \? and bill_type = \?$/)) {
      return [{ n: [...this.bills.values()].filter((b) => b.congress === values[0] && b.bill_type === values[1]).length }];
    }
    if (q(/^select vote_id, bill_id, previous_bill_id from reconcile_vote_bills\(\)$/)) {
      const rows = this.reconcile;
      this.reconcile = [];
      return rows;
    }
    if (q(/^select count\(\*\) filter \(where v\.bill_link = 'disagree'\)/)) return [this.linkCounts];
    if (q(/^select distinct c\.vote_id from bill_actions a/)) return this.missingVotes.map((vote_id) => ({ vote_id }));
    if (q(/^select cursor from sync_runs where job = \? and cursor is not null order by started_at desc limit 1$/)) {
      const cursor = this.cursors[values[0] as string];
      return cursor === undefined ? [] : [{ cursor }];
    }
    if (q(/^select cursor from sync_runs where job = 'backfill' and cursor is not null order by started_at desc limit 1$/)) {
      const cursor = this.cursors.backfill;
      return cursor === undefined ? [] : [{ cursor }];
    }
    throw new Error(`fake bills db: unexpected query: ${text}`);
  }

  private table(name: string): Map<string, Row[]> {
    return name === "bill_actions" ? this.actions : name === "bill_cosponsors" ? this.cosponsors : this.committees;
  }
}

export type Route = unknown | ((query: URLSearchParams) => unknown | Response);

/**
 * A fake api.congress.gov: path (without /v3) -> JSON body, or a function of the query. A path
 * not listed is a 404. Logs every request and the most requests in flight at once.
 */
export class FakeCongressGov {
  readonly requested: { path: string; query: URLSearchParams; apiKey: string | null }[] = [];
  inFlight = 0;
  maxInFlight = 0;
  /** How long each answer takes (lets the gate's limit show). */
  latency: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 1));

  constructor(readonly routes: Record<string, Route> = {}) {}

  count(path: string): number {
    return this.requested.filter((r) => r.path === path).length;
  }

  readonly fetch = (async (input: string | URL | Request) => {
    const request = input instanceof Request ? input : new Request(input);
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/v3/, "");
    this.requested.push({ path, query: url.searchParams, apiKey: request.headers.get("x-api-key") });
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await this.latency();
      const route = this.routes[path];
      if (route === undefined) return new Response("Not Found", { status: 404 });
      const body = typeof route === "function" ? (route as (q: URLSearchParams) => unknown)(url.searchParams) : route;
      if (body instanceof Response) return body;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    } finally {
      this.inFlight -= 1;
    }
  }) as typeof fetch;
}

/**
 * Routes for one fixture bill: the item and whichever of its lists have fixtures. A list the item
 * counts but the probe didn't save (H.J.Res. 1's cosponsors, H.Res. 9's committees) answers empty,
 * a stand-in made here rather than a fixture.
 */
export function fixtureBillRoutes(dir: "real" | "synthetic", congress: number, type: string, number: number): Record<string, unknown> {
  const base = `${dir}/bill-${congress}-${type}-${number}`;
  const item = billFixture(base) as { bill: Record<string, { count?: number } | undefined> };
  const routes: Record<string, unknown> = { [`/bill/${congress}/${type}/${number}`]: item };
  for (const list of ["actions", "cosponsors", "committees"]) {
    try {
      routes[`/bill/${congress}/${type}/${number}/${list}`] = billFixture(`${base}-${list}`);
    } catch {
      if ((item.bill[list]?.count ?? 0) > 0) routes[`/bill/${congress}/${type}/${number}/${list}`] = { [list]: [], pagination: { count: 0 } };
    }
  }
  return routes;
}

/** A synthetic bill (item, one action, no cosponsors or committees) for listings of many bills. */
export function syntheticBill(congress: number, type: string, number: number, updateDate = "2025-06-01T12:00:00Z"): Record<string, unknown> {
  return {
    [`/bill/${congress}/${type}/${number}`]: {
      bill: {
        congress, type: type.toUpperCase(), number: String(number), title: `Synthetic ${type} ${number}`, updateDate,
        introducedDate: "2025-06-01", originChamber: type.startsWith("s") ? "Senate" : "House",
        sponsors: [{ bioguideId: "Q900001", firstName: "Avery", lastName: "Example", fullName: "Rep. Example, Avery [D-ZZ-1]" }],
        actions: { count: 1 }, cosponsors: { count: 0, countIncludingWithdrawnCosponsors: 0 },
      },
    },
    [`/bill/${congress}/${type}/${number}/actions`]: {
      actions: type.startsWith("s")
        ? [{ actionDate: "2025-06-01", text: "Introduced in the Senate.", type: "IntroReferral", sourceSystem: { name: "Senate" } }]
        : [{ actionDate: "2025-06-01", text: "Introduced in House", actionCode: "Intro-H", type: "IntroReferral", sourceSystem: { code: 9, name: "Library of Congress" } }],
      pagination: { count: 1 },
    },
  };
}

/** A listing route over `entries`, paged by offset and limit like Congress.gov's. */
export function listingRoute(entries: () => Record<string, unknown>[]): (q: URLSearchParams) => unknown {
  return (q) => {
    const all = entries();
    const offset = Number(q.get("offset") ?? 0);
    const limit = Number(q.get("limit") ?? 20);
    return { bills: all.slice(offset, offset + limit), pagination: { count: all.length } };
  };
}

/** What a listing's fromDateTime and toDateTime select from entries with a known update time (both ends included). */
export function timedListing(entries: () => { entry: Record<string, unknown>; at: string }[], page: (matching: Record<string, unknown>[], q: URLSearchParams) => Record<string, unknown>[] = pageInOrder): (q: URLSearchParams) => unknown {
  return (q) => {
    const from = Date.parse(q.get("fromDateTime")!);
    const to = Date.parse(q.get("toDateTime")!);
    const matching = entries().filter((e) => Date.parse(e.at) >= from && Date.parse(e.at) <= to).map((e) => e.entry);
    return { bills: page(matching, q), pagination: { count: matching.length } };
  };
}

export function pageInOrder(matching: Record<string, unknown>[], q: URLSearchParams): Record<string, unknown>[] {
  const offset = Number(q.get("offset") ?? 0);
  return matching.slice(offset, offset + Number(q.get("limit") ?? 20));
}

/** A listing entry; like real listings, both update dates are bare dates by default. */
export function listEntry(congress: number, type: string, number: number, updateDate = "2025-06-01", updateDateIncludingText: string | null = updateDate) {
  return { congress, type: type.toUpperCase(), number: String(number), updateDate, ...(updateDateIncludingText ? { updateDateIncludingText } : {}) };
}

export interface BillContextOptions {
  budget?: RequestBudget;
  guard?: RunGuard;
  now?: () => Date;
}

export function billContext(db: FakeBillsDb, web: FakeCongressGov, options: BillContextOptions = {}): JobContext & { saved: unknown[] } {
  const saved: unknown[] = [];
  return {
    env: { congressGovApiKey: "test-key", databaseUrl: "x", contactUrl: "https://example.org" },
    sql: db.sql(),
    budget: options.budget ?? new RequestBudget(10_000),
    congressGov: {} as JobContext["congressGov"],
    guard: options.guard ?? new RunGuard({ sizeBytes: async () => 0, sizeLimitBytes: 1 }),
    xmlThrottle: new Throttle(0),
    senateThrottle: new Throttle(0),
    changedTags: new Set(),
    fetchFailures: [],
    summary: {},
    now: options.now ?? (() => new Date("2025-11-01T12:00:00Z")),
    fetchImpl: web.fetch,
    sleep: async () => {},
    saveCursor: async (cursor) => {
      saved.push(structuredClone(cursor));
    },
    saved,
  };
}

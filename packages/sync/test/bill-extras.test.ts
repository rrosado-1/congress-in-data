/**
 * Bill summaries and topic tags (bills/extras.ts): the HTML-to-text conversion, the parsers, and the
 * SQL against a real, migrated Postgres (PGlite).
 */
import type { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { RequestBudget, RunStoppedError } from "../src/budget.js";
import { CongressGovHttpError, Gate, SharedPause, type BillApi } from "../src/bills/api.js";
import {
  apiDateTime,
  dueSubjectBills,
  latestSummaries,
  normalizeSubjects,
  parseSubjectsPage,
  parseSummariesPage,
  refreshSubjects,
  SUBJECT_RECHECK_MS,
  subjectsLimit,
  summaryText,
  summaryWindowStart,
  syncSummaries,
  type ParsedSummary,
} from "../src/bills/extras.js";
import { RunGuard } from "../src/guard.js";
import { Throttle } from "../src/http.js";
import type { JobContext } from "../src/jobs/context.js";
import { migratedDb } from "./pglite.js";
import { pgliteSql } from "./pglite-sql.js";

describe("summaryText", () => {
  it("turns Congress.gov's HTML into marked blocks: a bold name, paragraphs, list items", () => {
    const html =
      "<p><strong>Further Continuing Appropriations Act, 2027</strong></p><p>This bill provides&nbsp;full-year <em>FY2027</em> appropriations&nbsp;&amp; extends:</p>" +
      "<ul><li>public health,</li><li><p>human services, and</p></li></ul><p>A <a href=\"https://example.org/x.pdf\">draft bill text</a> link keeps its words.</p>";
    expect(summaryText(html)).toBe(
      [
        "# Further Continuing Appropriations Act, 2027",
        "This bill provides full-year FY2027 appropriations & extends:",
        "• public health,",
        "• human services, and",
        "A draft bill text link keeps its words.",
      ].join("\n\n"),
    );
  });

  it("splits on <br>, decodes numeric entities, drops scripts and empty blocks, and keeps text outside any tag", () => {
    expect(summaryText("Line one<br>Line&#160;two &#x2014; &rsquo;s<br/><p> </p><script>alert(1)</script><div>Last</div>")).toBe(
      "Line one\n\nLine two — ’s\n\nLast",
    );
  });

  it("doesn't take a paragraph that starts like a marker, or one only partly bold, for a marked block", () => {
    expect(summaryText("<p># not a heading</p><p>• not a list</p><p><b>Partly</b> bold</p>")).toBe("# not a heading\n\n• not a list\n\nPartly bold");
  });

  it("reads loose HTML forgivingly: items left open, bold left open, a bare <, comments, numbered lists", () => {
    expect(summaryText("<ul><li>a<li>b</ul><p>After list</p>")).toBe("• a\n\n• b\n\nAfter list");
    expect(summaryText("<p><strong>Title</p><p>Body text</p>")).toBe("# Title\n\nBody text");
    expect(summaryText("<p>if x < 5 then</p><p>keep</p>")).toBe("if x < 5 then\n\nkeep");
    expect(summaryText("<p>a<!-- <b>hidden</b> -->b</p>")).toBe("ab");
    expect(summaryText("<ol><li>first</li><li><p>second</p><ul><li>inner</li></ul></li></ol><p>after</p>")).toBe(
      "• 1. first\n\n• 2. second\n\n• inner\n\nafter",
    );
    expect(summaryText("<li>stray item</li><p>then text</p>")).toBe("• stray item\n\nthen text");
    expect(summaryText("<p><b>Title<p>Body</p>")).toBe("# Title\n\nBody");
    expect(summaryText("<strong><p>Title</p></strong><p>Body</p>")).toBe("# Title\n\nBody");
    expect(summaryText("<p>Intro</p><b><p>T</p></b>")).toBe("Intro\n\n# T");
    expect(summaryText("<p><b>Title<br>Sub</b></p>")).toBe("# Title\n\n# Sub");
    expect(summaryText("<ol><li></li><li>real</li></ol>")).toBe("• 2. real");
    expect(summaryText("<ul><li>5.</li></ul>")).toBe("• 5.");
    // White space between tags (pretty-printed HTML) doesn't end bold that wraps a block.
    expect(summaryText("<p>Intro</p>\n<strong><p>Title</p></strong>\n<p>Body</p>")).toBe("Intro\n\n# Title\n\nBody");
    expect(summaryText("<b>\n<p>Title</p></b><p>Body</p>")).toBe("# Title\n\nBody");
    expect(summaryText("<div>\n  <b><p>Title</p></b>\n  <p>Body</p>\n</div>")).toBe("# Title\n\nBody");
    expect(summaryText("x&ensp;y &Eacute;t&eacute; &unknown; &#0;")).toBe("x y Été &unknown;"); // white space runs become one plain space
  });

  it("leaves no tag or angle-bracket markup behind", () => {
    const out = summaryText('<p onclick="x">a &lt;b&gt; <img src=x onerror=y> c</p>');
    expect(out).toBe("a <b> c");
    expect(out).not.toMatch(/<img|onerror/);
  });
});

const item = (over: Record<string, unknown> = {}) => ({
  actionDate: "2025-01-03",
  actionDesc: "Introduced in House",
  bill: { congress: 119, number: "1347", type: "HR" },
  text: "<p>This bill does a thing.</p>",
  updateDate: "2025-02-01T10:00:00Z",
  versionCode: "00",
  ...over,
});

describe("parseSummariesPage and latestSummaries", () => {
  it("reads each summary and skips one missing a required field or of another Congress", () => {
    const page = parseSummariesPage(
      { summaries: [item(), item({ bill: { congress: 118, number: "1", type: "HR" } }), item({ actionDate: null }), item({ text: "<p> </p>" })], pagination: { count: 4 } },
      119,
    );
    expect(page.count).toBe(4);
    expect(page.skipped).toBe(3);
    expect(page.summaries).toEqual([
      { billId: "119-hr-1347", congress: 119, versionCode: "00", actionDate: "2025-01-03", actionDesc: "Introduced in House", text: "This bill does a thing.", apiUpdateDate: "2025-02-01T10:00:00.000Z" },
    ]);
  });

  it("keeps the newest version of each bill: the latest action date, then the latest update", () => {
    const s = (bill: string, actionDate: string, apiUpdateDate: string, versionCode: string): ParsedSummary => ({ billId: bill, congress: 119, versionCode, actionDate, actionDesc: null, text: versionCode, apiUpdateDate });
    const out = latestSummaries([
      s("119-hr-1", "2025-03-01", "2025-03-05T00:00:00Z", "07"),
      s("119-hr-1", "2025-01-03", "2026-01-01T00:00:00Z", "00"), // revised later, but an older version
      s("119-s-2", "2025-01-03", "2025-01-05T00:00:00Z", "00"),
      s("119-s-2", "2025-01-03", "2025-01-09T00:00:00Z", "00b"),
    ]);
    expect(out.map((x) => `${x.billId} ${x.versionCode}`)).toEqual(["119-hr-1 07", "119-s-2 00b"]);
  });
});

describe("parseSubjectsPage and normalizeSubjects", () => {
  it("reads the legislative subjects' names; the policy area isn't one", () => {
    const page = parseSubjectsPage({
      pagination: { count: 3 },
      subjects: {
        legislativeSubjects: [{ name: "Sex offenses", updateDate: "2025-09-17T20:36:49Z" }, { name: "Border security and  unlawful immigration" }, { name: "" }],
        policyArea: { name: "Immigration" },
      },
    });
    expect(page).toEqual({ names: ["Sex offenses", "Border security and unlawful immigration"], count: 3 });
    expect(parseSubjectsPage({ subjects: { legislativeSubjects: [] } })).toEqual({ names: [], count: 0 });
  });

  it("sorts without regard to case and keeps each once", () => {
    expect(normalizeSubjects(["Higher education", "abortion", "Higher education", "Child health"])).toEqual(["abortion", "Child health", "Higher education"]);
  });
});

describe("subjectsLimit", () => {
  it("reads 300 at most, and leaves 50 of the run's requests", () => {
    expect(subjectsLimit(700)).toBe(300);
    expect(subjectsLimit(300)).toBe(250);
    expect(subjectsLimit(40)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Against Postgres
// ---------------------------------------------------------------------------

const NOW = new Date("2026-12-09T06:00:00Z");

async function seeded(): Promise<PGlite> {
  const db = await migratedDb();
  for (const [id, updated, checked] of [
    ["119-hr-1", "2026-12-01T00:00:00Z", null],
    ["119-hr-2", "2026-12-08T00:00:00Z", "2026-12-05T00:00:00Z"], // changed since its last read
    ["119-hr-3", "2026-11-01T00:00:00Z", "2026-11-20T00:00:00Z"], // read over two weeks ago
    ["119-hr-4", "2026-11-01T00:00:00Z", "2026-12-08T00:00:00Z"], // read yesterday: not due
    ["118-hr-9", "2024-11-01T00:00:00Z", null], // an earlier Congress
  ] as const) {
    const [congress, , number] = id.split("-");
    await db.query(`insert into bills (id, congress, bill_type, number, api_update_date, subjects_checked_at) values ($1, $2, 'hr', $3, $4, $5)`, [id, Number(congress), Number(number), updated, checked]);
  }
  return db;
}

function context(db: PGlite): JobContext {
  return {
    env: { congressGovApiKey: "test-key", databaseUrl: "x", contactUrl: "https://example.org" },
    sql: pgliteSql(db),
    budget: new RequestBudget(100),
    congressGov: {} as JobContext["congressGov"],
    guard: new RunGuard({ sizeBytes: async () => 0, sizeLimitBytes: 1 }),
    xmlThrottle: new Throttle(0),
    senateThrottle: new Throttle(0),
    changedTags: new Set(),
    fetchFailures: [],
    summary: {},
    now: () => NOW,
    fetchImpl: (async () => new Response("{}", { status: 500 })) as typeof fetch,
    sleep: async () => {},
  };
}

/** A BillApi answering from a function of the path and query; every call is logged. */
function fakeApi(answer: (path: string, query: Record<string, string | number>) => unknown): BillApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    gate: new Gate(4),
    pause: new SharedPause(Date.now, async () => {}),
    get: async (path, query = {}) => {
      calls.push(`${path}?${new URLSearchParams(Object.entries(query).map(([k, v]): [string, string] => [k, String(v)])).toString()}`);
      const out = answer(path, query);
      if (out instanceof Error) throw out;
      return out as Record<string, unknown>;
    },
  };
}

describe("subjects against Postgres", () => {
  it("picks bills never read, then changed since, then read over two weeks ago, from the Congresses asked", async () => {
    const db = await seeded();
    expect(await dueSubjectBills(pgliteSql(db), NOW, 10, 119)).toEqual(["119-hr-1", "119-hr-2", "119-hr-3"]);
    expect(await dueSubjectBills(pgliteSql(db), NOW, 2, 119)).toEqual(["119-hr-1", "119-hr-2"]);
    expect(await dueSubjectBills(pgliteSql(db), NOW, 0, 119)).toEqual([]);
    // A closed Congress's bills are rechecked only when they change.
    expect(await dueSubjectBills(pgliteSql(db), NOW, 10, 119, 120)).toEqual(["119-hr-1", "119-hr-2"]);
    expect(SUBJECT_RECHECK_MS).toBe(14 * 86400_000);
  });

  it("rechecks at most 60 bills a run, oldest read first", async () => {
    const db = await migratedDb();
    for (let n = 1; n <= 70; n++) {
      await db.query(`insert into bills (id, congress, bill_type, number, api_update_date, subjects_checked_at) values ($1, 119, 'hr', $2, '2026-01-01', $3)`, [
        `119-hr-${n}`,
        n,
        new Date(Date.UTC(2026, 9, 1) + n * 3600_000),
      ]);
    }
    await db.query(`insert into bills (id, congress, bill_type, number) values ('119-hr-999', 119, 'hr', 999)`);
    const due = await dueSubjectBills(pgliteSql(db), NOW, 300, 119);
    expect(due).toHaveLength(61);
    expect(due.slice(0, 3)).toEqual(["119-hr-999", "119-hr-1", "119-hr-2"]);
  });

  it("stores each bill's subjects, tags only the ones that changed, and pages past 250", async () => {
    const db = await seeded();
    await db.query(`update bills set subjects = '{"Taxation"}' where id = '119-hr-3'`);
    const many = Array.from({ length: 260 }, (_, i) => ({ name: `Subject ${String(i).padStart(3, "0")}` }));
    const api = fakeApi((path, query) => {
      if (path === "/bill/119/hr/1/subjects") return { subjects: { legislativeSubjects: [{ name: "Higher education" }, { name: "Child health" }] }, pagination: { count: 2 } };
      if (path === "/bill/119/hr/2/subjects") return { subjects: { legislativeSubjects: many.slice(Number(query.offset), Number(query.offset) + 250) }, pagination: { count: 260 } };
      if (path === "/bill/119/hr/3/subjects") return { subjects: { legislativeSubjects: [{ name: "Taxation" }] }, pagination: { count: 1 } };
      return new Error(`unexpected ${path}`);
    });
    const ctx = context(db);
    const stats = await refreshSubjects(ctx, api, { limit: 10, minCongress: 119 });
    expect(stats).toEqual({ due: 3, read: 3, changed: 2, requests: 4, failed: [] });
    const { rows } = await db.query<{ id: string; subjects: string[] | null; checked: boolean }>(
      `select id, subjects, subjects_checked_at = $1::timestamptz as checked from bills where congress = 119 order by id`,
      [NOW],
    );
    expect(rows[0]).toEqual({ id: "119-hr-1", subjects: ["Child health", "Higher education"], checked: true });
    expect(rows[1]!.subjects).toHaveLength(260);
    expect(rows[2]).toEqual({ id: "119-hr-3", subjects: ["Taxation"], checked: true });
    expect(rows[3]!.checked).toBe(false);
    expect([...ctx.changedTags].sort()).toEqual(["bill:119-hr-1", "bill:119-hr-2", "bills"]);
    // Nothing is due now.
    expect(await dueSubjectBills(pgliteSql(db), NOW, 10, 119)).toEqual([]);
    // The counts for the topics page.
    const counts = await db.query<{ subject: string; bills: number }>(`select * from bill_subject_counts(119::smallint) where subject in ('Child health', 'Taxation')`);
    expect(counts.rows).toEqual([
      { subject: "Child health", bills: 1 },
      { subject: "Taxation", bills: 1 },
    ]);
  });

  it("logs a bill that fails, lets it wait six hours, and goes on; a 404 is no subjects", async () => {
    const db = await seeded();
    const api = fakeApi((path) =>
      path.includes("/1/") ? new CongressGovHttpError(path, 500) : path.includes("/2/") ? new CongressGovHttpError(path, 404) : { subjects: { legislativeSubjects: [] }, pagination: { count: 0 } },
    );
    const ctx = context(db);
    const stats = await refreshSubjects(ctx, api, { limit: 10, minCongress: 119 });
    expect(stats.failed).toEqual(["119-hr-1"]);
    expect(stats.read).toBe(2);
    expect(stats.stopped).toBeUndefined();
    expect(ctx.fetchFailures).toEqual([]);
    const two = await db.query<{ subjects: string[] }>(`select subjects from bills where id = '119-hr-2'`);
    expect(two.rows[0]!.subjects).toEqual([]);
    expect(await dueSubjectBills(pgliteSql(db), NOW, 10, 119)).toEqual([]);
    expect(await dueSubjectBills(pgliteSql(db), new Date(NOW.getTime() + 7 * 3600_000), 10, 119)).toEqual(["119-hr-1"]);
  });

  it("stops the step after 20 failures and makes the run partial; a clean stop comes back with the counts", async () => {
    const db = await migratedDb();
    for (let n = 1; n <= 30; n++) await db.query(`insert into bills (id, congress, bill_type, number) values ($1, 119, 'hr', $2)`, [`119-hr-${n}`, n]);
    const ctx = context(db);
    const stats = await refreshSubjects(ctx, fakeApi((path) => new CongressGovHttpError(path, 500)), { limit: 30, minCongress: 119 });
    expect(stats.stopped).toBe("failures");
    expect(stats.failed.length).toBeGreaterThanOrEqual(20);
    expect(stats.failed.length).toBeLessThan(30);
    expect(ctx.fetchFailures).toHaveLength(stats.failed.length);

    const later = new Date(NOW.getTime() + 7 * 3600_000);
    const stopping = await refreshSubjects({ ...context(db), now: () => later }, fakeApi(() => new RunStoppedError("time_limit", "time's up")), { limit: 30, minCongress: 119 });
    expect(stopping.stopped).toBeInstanceOf(RunStoppedError);
    expect(stopping.read).toBe(0);
  });

  it("visitors can read the counts and the summaries, and nothing more", async () => {
    const db = await seeded();
    const { rows } = await db.query<{ select: boolean; insert: boolean; exec: boolean }>(`
      select has_table_privilege('anon', 'bill_summaries', 'select') as select,
             has_table_privilege('anon', 'bill_summaries', 'insert, update, delete, truncate, references, trigger') as write,
             has_column_privilege('anon', 'bills', 'subjects', 'update') as subjects_write,
             has_function_privilege('anon', 'bill_subject_counts(smallint)', 'execute') as exec`);
    expect(rows[0]).toEqual({ select: true, write: false, subjects_write: false, exec: true });
  });
});

describe("summaries against Postgres", () => {
  it("loads a Congress from its first year, then reads from a day before the newest stored update", async () => {
    const db = await seeded();
    const sql = pgliteSql(db);
    expect((await summaryWindowStart(sql, 119)).toISOString()).toBe("2025-01-01T00:00:00.000Z");
    const pages: Record<number, unknown> = {
      0: { summaries: Array.from({ length: 250 }, (_, i) => item({ bill: { congress: 119, number: String(i + 1), type: "HR" } })), pagination: { count: 252 } },
      250: {
        summaries: [
          item({ bill: { congress: 119, number: "1", type: "HR" }, actionDate: "2025-06-01", versionCode: "07", actionDesc: "Reported to House", updateDate: "2026-12-08T20:00:00Z", text: "<p>Reported version.</p>" }),
          item({ bill: { congress: 119, number: "7777", type: "S" } }), // a bill not stored yet: kept
        ],
        pagination: { count: 252 },
      },
    };
    const api = fakeApi((path, query) => (path === "/summaries/119" ? pages[Number(query.offset)] : new Error(`unexpected ${path}`)));
    const ctx = context(db);
    const stats = await syncSummaries(ctx, api, [119]);
    expect(stats).toEqual({ requests: 2, listed: 252, skipped: 0, written: 251, reread: 0 });
    expect(api.calls[0]).toBe(`/summaries/119?fromDateTime=2025-01-01T00%3A00%3A00Z&toDateTime=${encodeURIComponent(apiDateTime(NOW))}&sort=updateDate%2Basc&limit=250&offset=0`);
    const { rows } = await db.query<{ version_code: string; text: string; action_desc: string }>(`select version_code, text, action_desc from bill_summaries where bill_id = '119-hr-1'`);
    expect(rows[0]).toEqual({ version_code: "07", text: "Reported version.", action_desc: "Reported to House" });
    expect(ctx.changedTags.has("bill:119-hr-1")).toBe(true);
    expect((await summaryWindowStart(sql, 119)).toISOString()).toBe("2026-12-07T20:00:00.000Z");

    // The next run: an older version listed again changes nothing; a revision of the newest does.
    const next = fakeApi(() => ({
      summaries: [
        item({ bill: { congress: 119, number: "1", type: "HR" }, updateDate: "2026-12-09T01:00:00Z" }),
        item({ bill: { congress: 119, number: "2", type: "HR" }, updateDate: "2026-12-09T02:00:00Z", text: "<p>Revised.</p>" }),
      ],
      pagination: { count: 2 },
    }));
    const ctx2 = context(db);
    expect(await syncSummaries(ctx2, next, [119])).toMatchObject({ requests: 1, listed: 2, written: 1 });
    expect([...ctx2.changedTags].sort()).toEqual(["bill:119-hr-2", "bills"]);
    const after = await db.query<{ bill_id: string; text: string }>(`select bill_id, text from bill_summaries where bill_id in ('119-hr-1', '119-hr-2') order by bill_id`);
    expect(after.rows.map((r) => r.text)).toEqual(["Reported version.", "Revised."]);
  });

  it("takes a 404 for a new Congress with no summaries stored as none yet, and any other 404 as an error", async () => {
    const db = await seeded();
    const api = fakeApi((path) => (path === "/summaries/120" ? new CongressGovHttpError(path, 404) : { summaries: [item()], pagination: { count: 1 } }));
    const ctx = context(db);
    expect(await syncSummaries(ctx, api, [119, 120])).toMatchObject({ listed: 1, written: 1 });
    expect(ctx.fetchFailures).toEqual([]);
    await expect(syncSummaries(ctx, fakeApi((path) => new CongressGovHttpError(path, 404)), [119, 120])).rejects.toThrow("HTTP 404");
    await db.query(`update bill_summaries set congress = 120`);
    await expect(syncSummaries(ctx, api, [119, 120])).rejects.toThrow("HTTP 404");
  });

  it("stores a read cut short only if it came oldest first", async () => {
    const db = await seeded();
    let n = 0;
    // Every page full and a count far past the page cap; updates newest first, against the sort asked for.
    const api = fakeApi(() => ({
      summaries: Array.from({ length: 250 }, () => {
        n += 1;
        return item({ bill: { congress: 119, number: String(n), type: "HR" }, updateDate: new Date(Date.UTC(2026, 11, 1) - n * 60_000).toISOString() });
      }),
      pagination: { count: 100_000 },
    }));
    const ctx = context(db);
    const stats = await syncSummaries(ctx, api, [119]);
    expect(stats).toMatchObject({ requests: 60, written: 0, unordered: 1 });
    expect(ctx.fetchFailures).toHaveLength(1);
    expect((await db.query(`select count(*)::int as n from bill_summaries`)).rows[0]).toEqual({ n: 0 });
  });

  it("reads a listing again from its start when its count changes while it's read", async () => {
    const db = await seeded();
    let call = 0;
    const api = fakeApi((_, query) => {
      call += 1;
      const count = call === 2 ? 251 : 252; // the second page of the first read sees one leave
      return { summaries: Number(query.offset) === 0 ? [item()] : [], pagination: { count } };
    });
    const stats = await syncSummaries(context(db), api, [119]);
    expect(stats.reread).toBe(1);
  });
});

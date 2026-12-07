/**
 * Member photos: the link and credit parsers, paging Congress.gov's member list, and the store
 * against a migrated Postgres (PGlite). Members are Q9000xx, all fictional.
 */
import type { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { RequestBudget, RunStoppedError } from "../src/budget.js";
import { CongressGovHttpError, type BillApi } from "../src/bills/api.js";
import { RunGuard } from "../src/guard.js";
import { nightlySectionErrors } from "../src/health.js";
import { Throttle } from "../src/http.js";
import type { JobContext } from "../src/jobs/context.js";
import {
  MAX_CREDIT_LENGTH,
  MAX_MEMBER_PAGES,
  MEMBERS_TAG,
  parseMemberPage,
  photoCredit,
  photoUrl,
  readMemberPhotos,
  runMemberPhotos,
  storeMemberPhotos,
} from "../src/member-photos.js";
import { migratedDb } from "./pglite.js";
import { pgliteSql } from "./pglite-sql.js";

describe("photoUrl", () => {
  it("keeps Congress.gov member photos", () => {
    expect(photoUrl("https://www.congress.gov/img/member/h001082_200.jpg")).toBe("https://www.congress.gov/img/member/h001082_200.jpg");
    expect(photoUrl(" https://www.congress.gov/img/member/6b0f1b16534cdaf097b19d65_200.jpg ")).toBe("https://www.congress.gov/img/member/6b0f1b16534cdaf097b19d65_200.jpg");
  });
  it("drops a query or fragment", () => {
    expect(photoUrl("https://www.congress.gov/img/member/a_200.jpg?x=1#y")).toBe("https://www.congress.gov/img/member/a_200.jpg");
  });
  it("refuses anything else", () => {
    for (const bad of [
      null,
      42,
      "",
      "not a url",
      "http://www.congress.gov/img/member/a_200.jpg",
      "https://evil.example/img/member/a_200.jpg",
      "https://www.congress.gov.evil.example/img/member/a_200.jpg",
      "https://user:pw@www.congress.gov/img/member/a_200.jpg",
      "https://www.congress.gov:8443/img/member/a_200.jpg",
      "https://www.congress.gov/members/a",
      "https://www.congress.gov/img/member/../../x.jpg",
      "https://www.congress.gov/img/member/a.svg",
      "javascript:alert(1)",
    ]) {
      expect(photoUrl(bad), String(bad)).toBeNull();
    }
  });
});

describe("photoCredit", () => {
  it("keeps plain credits", () => {
    expect(photoCredit("Image courtesy of the Member")).toBe("Image courtesy of the Member");
    expect(photoCredit("  Official U.S. Senate Photo ")).toBe("Official U.S. Senate Photo");
  });
  it("takes the text out of HTML", () => {
    expect(
      photoCredit('<a href="http://www.senate.gov/artandhistory/history/common/generic/Photo_Collection_of_the_Senate_Historical_Office.htm">Courtesy U.S. Senate Historical Office</a>'),
    ).toBe("Courtesy U.S. Senate Historical Office");
    expect(photoCredit("<p>Official U.S. Senate Photo</p>")).toBe("Official U.S. Senate Photo");
    expect(
      photoCredit('Collection of the U.S. House of Representatives <a href="https://history.house.gov/Collection/Detail/25769820951" target="_blank" rel="noopener">About this object</a>'),
    ).toBe("Collection of the U.S. House of Representatives About this object");
  });
  it("decodes entities without letting markup back in", () => {
    expect(photoCredit("Smith &amp; Jones&#39;s &quot;photo&quot;")).toBe(`Smith & Jones's "photo"`);
    expect(photoCredit("&lt;script&gt;x&lt;/script&gt;")).toBe("script x /script");
  });
  it("is null when empty and cut when long", () => {
    expect(photoCredit(undefined)).toBeNull();
    expect(photoCredit("<br/>  ")).toBeNull();
    const long = photoCredit("a".repeat(500))!;
    expect(long.length).toBe(MAX_CREDIT_LENGTH);
    expect(long.endsWith("…")).toBe(true);
  });
});

const entry = (id: string, url: string | null = `https://www.congress.gov/img/member/${id.toLowerCase()}_200.jpg`, credit: unknown = "Image courtesy of the Member") => ({
  bioguideId: id,
  name: "Example, Avery",
  ...(url === null ? {} : { depiction: { imageUrl: url, attribution: credit } }),
});

describe("parseMemberPage", () => {
  it("reads members, skips unreadable entries and keeps listed members without a photo", () => {
    const page = parseMemberPage({
      members: [entry("Q900001"), entry("Q900002", null), entry("Q900003", "https://elsewhere.example/a.jpg"), { bioguideId: "bad" }, null, "x"],
      pagination: { count: 4 },
    });
    expect(page.count).toBe(4);
    expect(page.entries).toEqual([
      { bioguideId: "Q900001", photo: { bioguideId: "Q900001", url: "https://www.congress.gov/img/member/q900001_200.jpg", credit: "Image courtesy of the Member" } },
      { bioguideId: "Q900002", photo: null },
      { bioguideId: "Q900003", photo: null },
    ]);
  });
  it("reads an empty or odd body as no members", () => {
    expect(parseMemberPage(null)).toEqual({ entries: [], count: null });
    expect(parseMemberPage({ members: "x" })).toEqual({ entries: [], count: null });
  });
});

/** A fake Congress.gov member list; `pages[i]` answers offset i*250. */
function fakeApi(list: unknown[] | "404" | Error, pageSize = 250): BillApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    gate: {} as BillApi["gate"],
    pause: {} as BillApi["pause"],
    async get(path, query = {}) {
      calls.push(`${path}?offset=${query.offset}`);
      if (list === "404") throw new CongressGovHttpError(path, 404);
      if (list instanceof Error) throw list;
      const offset = Number(query.offset ?? 0);
      return { members: list.slice(offset, offset + pageSize), pagination: { count: list.length } } as never;
    },
  };
}

describe("readMemberPhotos", () => {
  it("pages until a page is empty", async () => {
    const list = Array.from({ length: 520 }, (_, i) => entry(`Q9${String(i).padStart(5, "0")}`));
    const api = fakeApi(list);
    const read = await readMemberPhotos(api, 119);
    expect(read).toMatchObject({ listed: 520, withoutPhoto: 0, count: 520, pages: 4 });
    expect(read!.photos).toHaveLength(520);
    expect(api.calls).toEqual(["/member/congress/119?offset=0", "/member/congress/119?offset=250", "/member/congress/119?offset=500", "/member/congress/119?offset=520"]);
  });
  it("stops at a page that adds no one new, and keeps a later photo over a missing one", async () => {
    const api = fakeApi([entry("Q900001", null), entry("Q900002"), entry("Q900001"), entry("Q900002")], 2);
    const read = await readMemberPhotos(api, 119);
    expect(read).toMatchObject({ listed: 2, withoutPhoto: 0, pages: 2 });
    expect(read!.photos.map((p) => p.bioguideId)).toEqual(["Q900001", "Q900002"]);
  });
  it("is null when the Congress isn't listed yet", async () => {
    expect(await readMemberPhotos(fakeApi("404"), 120)).toBeNull();
  });
  it("gives up after MAX_MEMBER_PAGES pages that keep adding members", async () => {
    const list = Array.from({ length: (MAX_MEMBER_PAGES + 1) * 250 }, (_, i) => entry(`Q9${String(i).padStart(5, "0")}`));
    await expect(readMemberPhotos(fakeApi(list), 119)).rejects.toThrow(/still had new members/);
  });
});

async function seeded(): Promise<PGlite> {
  const db = await migratedDb();
  await db.exec(`
    insert into members (bioguide_id, first_name, last_name, full_name) values
      ('Q900001', 'Avery', 'Example', 'Avery Example'), ('Q900002', 'Jordan', 'Sample', 'Jordan Sample'),
      ('Q900003', 'Casey', 'Placeholder', 'Casey Placeholder');
  `);
  return db;
}

async function photos(db: PGlite): Promise<string[]> {
  const { rows } = await db.query<{ s: string }>(`select bioguide_id || ' ' || coalesce(depiction_url, '-') || ' ' || coalesce(depiction_credit, '-') as s from members order by bioguide_id`);
  return rows.map((r) => r.s);
}

describe("storeMemberPhotos", () => {
  it("writes only changed rows, and leaves members it isn't given alone", async () => {
    const db = await seeded();
    const sql = pgliteSql(db);
    const a = { bioguideId: "Q900001", url: "https://www.congress.gov/img/member/a.jpg", credit: "Official U.S. Senate Photo" };
    const b = { bioguideId: "Q900002", url: "https://www.congress.gov/img/member/b.jpg", credit: null };
    const ghost = { bioguideId: "Q900099", url: "https://www.congress.gov/img/member/z.jpg", credit: null };
    expect(await storeMemberPhotos(sql, [a, b, ghost])).toEqual({ changed: ["Q900001", "Q900002"], matched: 2 });
    expect(await photos(db)).toEqual([
      "Q900001 https://www.congress.gov/img/member/a.jpg Official U.S. Senate Photo",
      "Q900002 https://www.congress.gov/img/member/b.jpg -",
      "Q900003 - -",
    ]);
    // Same again: nothing changes. A new credit for one: only that row.
    expect((await storeMemberPhotos(sql, [a, b])).changed).toEqual([]);
    expect((await storeMemberPhotos(sql, [a, { ...b, credit: "GPO Member Guide" }])).changed).toEqual(["Q900002"]);
    // A night that doesn't list Q900001 keeps its photo.
    await storeMemberPhotos(sql, [{ ...b, credit: "GPO Member Guide" }]);
    expect((await photos(db))[0]).toBe("Q900001 https://www.congress.gov/img/member/a.jpg Official U.S. Senate Photo");
  });
  it("does nothing with no photos", async () => {
    const db = await seeded();
    expect(await storeMemberPhotos(pgliteSql(db), [])).toEqual({ changed: [], matched: 0 });
  });
});

function context(db: PGlite, now = new Date("2026-12-07T08:17:00Z")): JobContext {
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
    now: () => now,
    fetchImpl: (async () => new Response("{}", { status: 500 })) as typeof fetch,
    sleep: async () => {},
  };
}

describe("runMemberPhotos", () => {
  it("stores the current Congress's photos, records what it did and tags the member pages", async () => {
    const db = await seeded();
    const ctx = context(db);
    const api = fakeApi([entry("Q900001"), entry("Q900002", null), entry("Q900005", undefined, null)]);
    await runMemberPhotos(ctx, api);
    expect(api.calls[0]).toBe("/member/congress/119?offset=0");
    expect(ctx.summary.member_photos).toEqual({ congress: 119, listed: 3, withPhoto: 2, withoutPhoto: 1, withoutCredit: 1, notStored: 1, changed: 1, pages: 2, count: 3 });
    expect([...ctx.changedTags]).toEqual([MEMBERS_TAG]);
    expect(nightlySectionErrors(ctx.summary)).toEqual([]);
  });
  it("adds no tag when nothing changed", async () => {
    const db = await seeded();
    await runMemberPhotos(context(db), fakeApi([entry("Q900001")]));
    const ctx = context(db);
    await runMemberPhotos(ctx, fakeApi([entry("Q900001")]));
    expect(ctx.changedTags.size).toBe(0);
  });
  it("notes a Congress not listed yet and keeps stored photos", async () => {
    const db = await seeded();
    await runMemberPhotos(context(db), fakeApi([entry("Q900001")]));
    const ctx = context(db, new Date("2027-01-04T08:17:00Z"));
    await runMemberPhotos(ctx, fakeApi("404"));
    expect(ctx.summary.member_photos).toEqual({ congress: 120, notListed: true });
    expect((await photos(db))[0]).toBe("Q900001 https://www.congress.gov/img/member/q900001_200.jpg Image courtesy of the Member");
  });
  it("records a failure for the health check without throwing", async () => {
    const db = await seeded();
    const ctx = context(db);
    await runMemberPhotos(ctx, fakeApi(new CongressGovHttpError("/member/congress/119", 500)));
    expect(ctx.summary.member_photos).toMatchObject({ congress: 119, error: expect.any(String) });
    expect(nightlySectionErrors(ctx.summary)).toEqual([expect.stringMatching(/^member_photos: /)]);
  });
  it("passes a clean stop on", async () => {
    const db = await seeded();
    await expect(runMemberPhotos(context(db), fakeApi(new RunStoppedError("request_budget", "spent")))).rejects.toBeInstanceOf(RunStoppedError);
  });
});

/**
 * TEMPORARY: measures Congress.gov bill summaries and legislative subjects for the 119th Congress
 * before the sync stores them. Prints totals only (plus a few short examples) to the run log;
 * writes nothing to the database. About 250 requests, straight to Congress.gov.
 *
 *   CONGRESS_GOV_API_KEY=... npx tsx scripts/probe-extras.ts
 */
const BASE = "https://api.congress.gov/v3";
const apiKey = process.env.CONGRESS_GOV_API_KEY?.trim();
if (!apiKey) throw new Error("CONGRESS_GOV_API_KEY isn't set");
const TYPES = ["hr", "s", "hjres", "sjres", "hconres", "sconres", "hres", "sres"];
const MAX_REQUESTS = 300;
const SUBJECT_SAMPLE = 40;
let requests = 0;
type Json = Record<string, any>;

function clean(s: string): string {
  return s.split(apiKey!).join("[key]");
}

async function get(path: string, query: Record<string, string | number> = {}): Promise<Json> {
  if (requests >= MAX_REQUESTS) throw new Error(`stopping at ${MAX_REQUESTS} requests`);
  requests += 1;
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  url.searchParams.set("format", "json");
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { headers: { "X-Api-Key": apiKey!, Accept: "application/json" } });
    const body = await r.text();
    if (r.ok) return JSON.parse(body) as Json;
    if (attempt >= 3) throw new Error(`${r.status} ${path}: ${clean(body).slice(0, 200)}`);
    await new Promise((res) => setTimeout(res, 3000 * (attempt + 1)));
  }
}

function keysOf(o: unknown): string {
  return o && typeof o === "object" ? Object.keys(o as object).sort().join(",") : String(o);
}

interface Summ { bill: string; version: string; actionDate: string; updateDate: string; len: number; text: string; actionDesc: string }

async function main(): Promise<void> {
  const out: Json = {};
  // A. Every summary of the 119th, by bill type.
  const summaries: Summ[] = [];
  const perType: Json = {};
  let firstItemKeys = "";
  let firstBillKeys = "";
  const WINDOW = { fromDateTime: "2025-01-01T00:00:00Z", toDateTime: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
  const noWindow: Json = {};
  for (const type of ["hr", "s"]) noWindow[type] = (await get(`/summaries/119/${type}`, { limit: 1 })).pagination?.count;
  out.noWindowCounts = noWindow;
  out.allTypesWindowCount = (await get(`/summaries/119`, { limit: 1, ...WINDOW })).pagination?.count;
  for (const type of TYPES) {
    let count = 0;
    let pages = 0;
    for (let offset = 0; ; offset += 250) {
      const page = await get(`/summaries/119/${type}`, { limit: 250, offset, ...WINDOW });
      pages += 1;
      count = page.pagination?.count ?? 0;
      const items: Json[] = page.summaries ?? [];
      if (!firstItemKeys && items[0]) {
        firstItemKeys = keysOf(items[0]);
        firstBillKeys = keysOf(items[0].bill);
      }
      for (const s of items) {
        const b = s.bill ?? {};
        summaries.push({
          bill: `119-${String(b.type ?? "").toLowerCase()}-${b.number}`,
          version: String(s.versionCode ?? ""),
          actionDate: String(s.actionDate ?? ""),
          updateDate: String(s.updateDate ?? ""),
          len: String(s.text ?? "").length,
          text: String(s.text ?? ""),
          actionDesc: String(s.actionDesc ?? ""),
        });
      }
      if (items.length === 0 || offset + 250 >= count) break;
    }
    perType[type] = { count, pages };
  }
  const latest = new Map<string, Summ>();
  for (const s of summaries) {
    const cur = latest.get(s.bill);
    if (!cur || s.actionDate > cur.actionDate || (s.actionDate === cur.actionDate && s.updateDate > cur.updateDate)) latest.set(s.bill, s);
  }
  const latestLens = [...latest.values()].map((s) => s.len).sort((a, b) => a - b);
  const tags = new Map<string, number>();
  for (const s of latest.values()) for (const m of s.text.matchAll(/<([a-zA-Z0-9]+)/g)) tags.set(m[1]!.toLowerCase(), (tags.get(m[1]!.toLowerCase()) ?? 0) + 1);
  const entities = new Map<string, number>();
  for (const s of latest.values()) for (const m of s.text.matchAll(/&[a-zA-Z#0-9]+;/g)) entities.set(m[0], (entities.get(m[0]) ?? 0) + 1);
  out.summaries = {
    perType,
    itemKeys: firstItemKeys,
    billKeys: firstBillKeys,
    total: summaries.length,
    billsWithSummary: latest.size,
    bytesAllVersions: summaries.reduce((n, s) => n + s.len, 0),
    bytesLatestOnly: latestLens.reduce((n, l) => n + l, 0),
    latestLength: { min: latestLens[0], median: latestLens[Math.floor(latestLens.length / 2)], p95: latestLens[Math.floor(latestLens.length * 0.95)], max: latestLens.at(-1) },
    versionCodes: Object.fromEntries([...summaries.reduce((m, s) => m.set(s.version, (m.get(s.version) ?? 0) + 1), new Map<string, number>())]),
    actionDescs: Object.fromEntries([...summaries.reduce((m, s) => m.set(s.actionDesc, (m.get(s.actionDesc) ?? 0) + 1), new Map<string, number>())].slice(0, 20)),
    htmlTags: Object.fromEntries(tags),
    entities: Object.fromEntries([...entities].sort((a, b) => b[1] - a[1]).slice(0, 25)),
    examples: [...latest.values()].filter((s) => s.text.includes("<li>") || s.text.includes("<a ")).slice(0, 2).map((s) => ({ bill: s.bill, text: s.text.slice(0, 2500) })),
    listOrderFirst5: summaries.slice(0, 5).map((s) => `${s.bill} ${s.updateDate}`),
  };
  // B. The updated-summaries listing for the last two days.
  const from = new Date(Date.now() - 2 * 86400_000).toISOString().replace(/\.\d+Z$/, "Z");
  const recent = await get(`/summaries/119`, { limit: 250, fromDateTime: from, sort: "updateDate+desc" });
  out.recentSummaries = { from, count: recent.pagination?.count, first5: (recent.summaries ?? []).slice(0, 5).map((s: Json) => `${s.bill?.type}${s.bill?.number} upd ${s.updateDate} lastSummaryUpdate ${s.lastSummaryUpdateDate ?? "-"} billUpd ${s.bill?.updateDate ?? "-"}`) };

  // C. Subjects for a spread sample of bills, with each listing's updateDate.
  const listed: Json[] = [];
  const typeCounts: Json = {};
  for (const type of TYPES) {
    const first = await get(`/bill/119/${type}`, { limit: 250, offset: 0 });
    const count: number = first.pagination?.count ?? 0;
    typeCounts[type] = count;
    const offsets = count > 250 ? [0, Math.floor(count / 2), Math.max(0, count - 250)] : [0];
    for (const offset of offsets) {
      const page = offset === 0 ? first : await get(`/bill/119/${type}`, { limit: 250, offset });
      for (const b of page.bills ?? []) listed.push(b);
    }
  }
  const totalBills = Object.values(typeCounts).reduce((n: number, c) => n + (c as number), 0);
  const step = Math.max(1, Math.floor(listed.length / SUBJECT_SAMPLE));
  const sample = listed.filter((_, i) => i % step === 0).slice(0, SUBJECT_SAMPLE);
  const counts: number[] = [];
  const names = new Map<string, number>();
  let nameBytes = 0;
  let subjectKeys = "";
  let laterThanBill = 0;
  let withSubjects = 0;
  const pagination: number[] = [];
  const examples: string[] = [];
  const perBill: string[] = [];
  for (const b of sample) {
    const page = await get(`/bill/119/${String(b.type).toLowerCase()}/${b.number}/subjects`, { limit: 250 });
    if (!subjectKeys) subjectKeys = `top: ${keysOf(page)}; subjects: ${keysOf(page.subjects)}; item: ${keysOf(page.subjects?.legislativeSubjects?.[0])}`;
    const subs: Json[] = page.subjects?.legislativeSubjects ?? [];
    pagination.push(page.pagination?.count ?? -1);
    counts.push(subs.length);
    if (subs.length > 0) withSubjects += 1;
    for (const s of subs) {
      const n = String(s.name ?? "");
      nameBytes += n.length;
      names.set(n, (names.get(n) ?? 0) + 1);
      if (s.updateDate && b.updateDate && String(s.updateDate) > String(b.updateDate) + "T23:59:59Z") laterThanBill += 1;
    }
    const bs = await get(`/bill/119/${String(b.type).toLowerCase()}/${b.number}/summaries`, { limit: 250 });
    const n = (bs.summaries ?? []).length;
    const inList = summaries.filter((x) => x.bill === `119-${String(b.type).toLowerCase()}-${b.number}`).length;
    perBill.push(`${b.type}${b.number}: bill endpoint ${n}, list ${inList}`);
    if (examples.length < 3 && subs.length > 0) examples.push(`${b.type}${b.number} (listing upd ${b.updateDate}): ${subs.slice(0, 8).map((s) => `${s.name} [${s.updateDate}]`).join("; ")}; policyArea ${JSON.stringify(page.subjects?.policyArea)}`);
  }
  const sorted = [...counts].sort((a, b) => a - b);
  const avg = counts.reduce((n, c) => n + c, 0) / counts.length;
  out.subjects = {
    typeCounts,
    totalBills,
    sampled: sample.length,
    keys: subjectKeys,
    withSubjects,
    avgPerBill: Math.round(avg * 100) / 100,
    avgOfThoseWithSubjects: withSubjects ? Math.round((counts.reduce((n, c) => n + c, 0) / withSubjects) * 100) / 100 : 0,
    median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.floor(sorted.length * 0.95)],
    max: sorted.at(-1),
    paginationCounts: { over250: pagination.filter((c) => c > 250).length, missing: pagination.filter((c) => c < 0).length },
    distinctNamesInSample: names.size,
    avgNameLength: Math.round((nameBytes / Math.max(1, counts.reduce((n, c) => n + c, 0))) * 10) / 10,
    subjectUpdateAfterListingDay: laterThanBill,
    estimatedRows: Math.round(avg * totalBills),
    top: [...names].sort((a, b) => b[1] - a[1]).slice(0, 15),
    examples,
    perBill: perBill.filter((l) => !l.endsWith("endpoint 0, list 0")),
    perBillEmpty: perBill.filter((l) => l.endsWith("endpoint 0, list 0")).length,
  };
  // D. Do summaries land after the bill's own updateDate (would the bill listing miss them)?
  const listedUpd = new Map<string, string>(listed.map((b) => [`119-${String(b.type).toLowerCase()}-${b.number}`, String(b.updateDate)]));
  let compared = 0;
  let summaryAfterBill = 0;
  for (const s of latest.values()) {
    const u = listedUpd.get(s.bill);
    if (!u) continue;
    compared += 1;
    if (s.updateDate.slice(0, 10) > u.slice(0, 10)) summaryAfterBill += 1;
  }
  out.summaryVsBillUpdate = { compared, summaryUpdatedAfterBillDay: summaryAfterBill };
  out.requests = requests;
  console.log("PROBE-RESULT " + clean(JSON.stringify(out, null, 1)));
}

main().catch((e) => {
  console.error(clean(e instanceof Error ? e.message : String(e)));
  process.exit(1);
});

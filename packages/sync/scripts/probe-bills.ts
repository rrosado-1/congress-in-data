/**
 * Saves about 20 real Congress.gov bill responses, to check the bill parsers' synthetic fixtures
 * against (test/fixtures/congress-gov/bills/README.md lists what to check). Run by the "Probe
 * Congress.gov bills" workflow, which uploads the folder as an artifact; writes nothing to the
 * database.
 *
 *   CONGRESS_GOV_API_KEY=... PROBE_OUT_DIR=probe-out npx tsx scripts/probe-bills.ts [hr/1234 s/56 ...]
 *
 * - The key is read from the environment only and sent as the X-Api-Key header, never in a URL.
 *   Every saved URL has any api_key parameter removed, and the run fails if the key appears
 *   anywhere in what it saved.
 * - Reads: a page of each listing (/bill/119/hr, the updated-bills listing for the last day,
 *   /law/119), then for a bill that became law, a Senate bill, an H.J.Res. and an H.Res. (the
 *   newest of each listing), the item, actions, cosponsors and committees. Extra bills of the
 *   119th Congress can be named as arguments (type/number), e.g. a vetoed one: the API has no
 *   listing of vetoed bills.
 * - Requests go straight to Congress.gov, outside the sync's request ledger; about 20 of the key's
 *   5,000 an hour.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripApiKey } from "../src/congress-gov/client.js";

const BASE = "https://api.congress.gov/v3";
const CONGRESS = 119;
const MAX_REQUESTS = 40;

const apiKey = process.env.CONGRESS_GOV_API_KEY?.trim();
if (!apiKey) throw new Error("CONGRESS_GOV_API_KEY isn't set");
const outDir = process.env.PROBE_OUT_DIR?.trim() || "probe-out";

interface Saved {
  file: string;
  url: string;
  status: number;
  bytes: number;
}

const index: Saved[] = [];
let requests = 0;

async function get(path: string, query: Record<string, string | number> = {}): Promise<Record<string, unknown> | null> {
  if (requests >= MAX_REQUESTS) throw new Error(`stopping at ${MAX_REQUESTS} requests`);
  requests += 1;
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  url.searchParams.set("format", "json");
  const response = await fetch(url, { headers: { "X-Api-Key": apiKey!, Accept: "application/json" } });
  const body = await response.text();
  const file = `${path.replace(/^\//, "").replace(/\//g, "-")}${query.fromDateTime ? "-updated" : ""}.json`;
  const clean = stripApiKey(body);
  await writeFile(join(outDir, file), clean);
  index.push({ file, url: stripApiKey(url.toString()), status: response.status, bytes: clean.length });
  console.log(`${response.status} ${path} (${clean.length} bytes)`);
  if (!response.ok) return null;
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return null;
  }
}

type Listed = { congress?: number; type?: string; number?: string | number };

function first(list: Record<string, unknown> | null): Listed | null {
  const bills = list?.bills;
  return Array.isArray(bills) && bills.length > 0 ? (bills[0] as Listed) : null;
}

async function bill(type: string, number: string | number, lists: ("actions" | "cosponsors" | "committees")[]): Promise<void> {
  const base = `/bill/${CONGRESS}/${type.toLowerCase()}/${number}`;
  await get(base);
  for (const list of lists) await get(`${base}/${list}`, { limit: 250 });
}

async function main(): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const now = new Date();
  const dayAgo = new Date(now.getTime() - 24 * 3600_000);
  const apiTime = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

  await get(`/bill/${CONGRESS}/hr`, { limit: 5 });
  await get("/bill", { fromDateTime: apiTime(dayAgo), toDateTime: apiTime(now), limit: 5 });
  const laws = await get(`/law/${CONGRESS}`, { limit: 5 });

  const law = first(laws);
  if (law?.type && law.number) await bill(law.type, law.number, ["actions", "cosponsors", "committees"]);
  for (const [type, lists] of [
    ["s", ["actions", "cosponsors", "committees"]],
    ["hjres", ["actions", "committees"]],
    ["hres", ["actions"]],
  ] as const) {
    const newest = first(await get(`/bill/${CONGRESS}/${type}`, { limit: 1 }));
    if (newest?.number) await bill(type, newest.number, [...lists]);
  }
  for (const arg of process.argv.slice(2)) {
    const m = /^([a-z]+)\/(\d+)$/i.exec(arg.trim());
    if (!m) throw new Error(`expected type/number (e.g. hr/1234), got ${arg}`);
    await bill(m[1]!, m[2]!, ["actions", "cosponsors", "committees"]);
  }

  await writeFile(join(outDir, "index.json"), JSON.stringify({ savedAt: now.toISOString(), requests, responses: index }, null, 2) + "\n");

  // The key must not be anywhere in what's uploaded.
  for (const name of await readdir(outDir)) {
    if ((await readFile(join(outDir, name), "utf8")).includes(apiKey!)) throw new Error(`${name} contains the API key; not uploading`);
  }
  console.log(`saved ${index.length} responses to ${outDir} (${requests} requests)`);
}

await main();

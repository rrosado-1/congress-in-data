/**
 * Saves real responses to check the sync's parsers and fixtures against (bills: about 20
 * Congress.gov responses, test/fixtures/congress-gov/bills/README.md lists what to check;
 * committees: Congress.gov's committee lists and details and congress-legislators' two committee
 * files). Run by the "Probe Congress.gov bills and committees" workflow, which uploads the folder
 * as an artifact; writes nothing to the database.
 *
 *   CONGRESS_GOV_API_KEY=... PROBE_OUT_DIR=probe-out PROBE_WHAT=bills|committees|both \
 *     npx tsx scripts/probe-bills.ts [hr/1234 s/56 ...]
 *
 * - The key is read from the environment only and sent as the X-Api-Key header, never in a URL.
 *   Every saved URL has any api_key parameter removed, and the run fails if the key appears
 *   anywhere in what it saved.
 * - PROBE_WHAT picks what to save (bills when unset, as before).
 * - Bills: a page of each listing (/bill/119/hr, the updated-bills listing for the last day,
 *   /law/119), then for a bill that became law, a Senate bill, an H.J.Res. and an H.Res. (the
 *   newest of each listing), the item, actions, cosponsors and committees. Extra bills of the
 *   119th Congress can be named as arguments (type/number), e.g. a vetoed one: the API has no
 *   listing of vetoed bills.
 * - Committees: every page of /committee/119/{house,senate,joint} at 250 a page; one full
 *   committee's detail, both as /committee/{chamber}/{code} and /committee/119/{chamber}/{code}
 *   (PROBE_COMMITTEE, default house/hsju00); one subcommittee's detail (PROBE_SUBCOMMITTEE, else
 *   one the House list names under that committee, else house/hsag03), to see whether
 *   subcommittees have their own records; and congress-legislators' committees-current.json and
 *   committee-membership-current.json (GitHub Pages, no key). Each committee file's shape is
 *   printed in the run log and saved in shapes.txt (paths, types, counts, and the values or ID
 *   patterns of string fields), without assuming any field names.
 * - Congress.gov requests go straight to Congress.gov, outside the sync's request ledger, and stop
 *   at MAX_REQUESTS: about 20 for bills and about 8 for committees, of the key's 5,000 an hour.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripApiKey } from "../src/congress-gov/client.js";
import { congressLegislatorsFiles } from "../src/sources/congress-legislators.js";
import { userAgent } from "../src/http.js";
import { describeShape } from "./probe-shape.js";

const BASE = "https://api.congress.gov/v3";
const CONGRESS = 119;
const MAX_REQUESTS = 40;
/** Pages of one chamber's committee list; at 250 a page a chamber needs one or two. */
const MAX_COMMITTEE_LIST_PAGES = 4;

const apiKey = process.env.CONGRESS_GOV_API_KEY?.trim();
if (!apiKey) throw new Error("CONGRESS_GOV_API_KEY isn't set");
const outDir = process.env.PROBE_OUT_DIR?.trim() || "probe-out";
const what = process.env.PROBE_WHAT?.trim() || "bills";
if (!["bills", "committees", "both"].includes(what)) throw new Error(`PROBE_WHAT must be bills, committees or both, not ${what}`);

interface Saved {
  file: string;
  url: string;
  status: number;
  bytes: number;
}

const index: Saved[] = [];
const shapes: string[] = [];
let requests = 0;

type Json = Record<string, unknown>;

async function get(path: string, query: Record<string, string | number> = {}, suffix = ""): Promise<Json | null> {
  if (requests >= MAX_REQUESTS) throw new Error(`stopping at ${MAX_REQUESTS} requests`);
  requests += 1;
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  url.searchParams.set("format", "json");
  const response = await fetch(url, { headers: { "X-Api-Key": apiKey!, Accept: "application/json" } });
  const body = await response.text();
  const file = `${path.replace(/^\//, "").replace(/\//g, "-")}${query.fromDateTime ? "-updated" : ""}${suffix}.json`;
  const clean = stripApiKey(body);
  await writeFile(join(outDir, file), clean);
  index.push({ file, url: stripApiKey(url.toString()), status: response.status, bytes: clean.length });
  console.log(`${response.status} ${path}${suffix} (${clean.length} bytes)`);
  if (!response.ok) return null;
  try {
    // The cleaned copy, so nothing printed from it (the shape summary) can carry the key.
    return JSON.parse(clean) as Json;
  } catch {
    return null;
  }
}

/** A file outside Congress.gov (no key), saved as received. */
async function getFile(url: string, file: string): Promise<unknown> {
  const response = await fetch(url, { headers: { "user-agent": userAgent(process.env.SYNC_CONTACT_URL?.trim() || "https://github.com/rrosado-1/congress-in-data") } });
  const body = await response.text();
  await writeFile(join(outDir, file), body);
  index.push({ file, url, status: response.status, bytes: body.length });
  console.log(`${response.status} ${url} (${body.length} bytes)`);
  if (!response.ok) return null;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}

function shape(file: string, doc: unknown): void {
  const lines = [`== ${file}`, ...(doc === null ? ["(not JSON, or not saved)"] : describeShape(doc))];
  shapes.push(...lines, "");
  console.log(lines.join("\n"));
}

// ---------------------------------------------------------------------------
// Bills
// ---------------------------------------------------------------------------

type Listed = { congress?: number; type?: string; number?: string | number };

function first(list: Json | null): Listed | null {
  const bills = list?.bills;
  return Array.isArray(bills) && bills.length > 0 ? (bills[0] as Listed) : null;
}

async function bill(type: string, number: string | number, lists: ("actions" | "cosponsors" | "committees")[]): Promise<void> {
  const base = `/bill/${CONGRESS}/${type.toLowerCase()}/${number}`;
  await get(base);
  for (const list of lists) await get(`${base}/${list}`, { limit: 250 });
}

async function probeBills(now: Date): Promise<void> {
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
}

// ---------------------------------------------------------------------------
// Committees
// ---------------------------------------------------------------------------

/** The list in a Congress.gov list response: its first top-level array (the wrapper isn't in the spec). */
function listItems(body: Json): unknown[] {
  for (const value of Object.values(body)) if (Array.isArray(value)) return value;
  return [];
}

/** Every string under a key named systemCode, at any depth: only to pick a subcommittee to probe. */
function systemCodes(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) systemCodes(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "systemCode" && typeof v === "string") out.push(v.toLowerCase());
      else systemCodes(v, out);
    }
  }
  return out;
}

function chamberAndCode(value: string, what: string): [string, string] {
  const m = /^(house|senate|joint)\/([a-z]{4}\d{2})$/i.exec(value.trim());
  if (!m) throw new Error(`${what}: expected chamber/code (e.g. house/hsju00), got ${value}`);
  return [m[1]!.toLowerCase(), m[2]!.toLowerCase()];
}

async function probeCommittees(): Promise<void> {
  const seen: string[] = [];
  for (const chamber of ["house", "senate", "joint"]) {
    let offset = 0;
    for (let page = 0; page < MAX_COMMITTEE_LIST_PAGES; page++) {
      const suffix = offset === 0 ? "" : `-offset-${offset}`;
      const body = await get(`/committee/${CONGRESS}/${chamber}`, { limit: 250, offset }, suffix);
      shape(`committee-${CONGRESS}-${chamber}${suffix}.json`, body);
      if (!body) break;
      const items = listItems(body);
      seen.push(...systemCodes(items));
      offset += items.length;
      const pagination = (body.pagination ?? {}) as { count?: unknown; next?: unknown };
      const count = typeof pagination.count === "number" ? pagination.count : undefined;
      console.log(`${chamber}: ${items.length} items on this page, ${offset} so far, pagination.count ${count ?? "absent"}, next ${pagination.next ? "present" : "absent"}`);
      if (items.length === 0 || (!pagination.next && (count === undefined || offset >= count))) break;
    }
  }

  const [fullChamber, fullCode] = chamberAndCode(process.env.PROBE_COMMITTEE?.trim() || "house/hsju00", "PROBE_COMMITTEE");
  shape(`committee-${fullChamber}-${fullCode}.json`, await get(`/committee/${fullChamber}/${fullCode}`));
  shape(`committee-${CONGRESS}-${fullChamber}-${fullCode}.json`, await get(`/committee/${CONGRESS}/${fullChamber}/${fullCode}`));

  const named = process.env.PROBE_SUBCOMMITTEE?.trim();
  const sameCommittee = seen.find((c) => c.startsWith(fullCode.slice(0, 4)) && !c.endsWith("00"));
  const [subChamber, subCode] = named
    ? chamberAndCode(named, "PROBE_SUBCOMMITTEE")
    : sameCommittee
      ? [fullChamber, sameCommittee]
      : ["house", "hsag03"];
  shape(`committee-${subChamber}-${subCode}.json`, await get(`/committee/${subChamber}/${subCode}`));

  for (const [url, file] of [
    [congressLegislatorsFiles.committeesCurrent, "congress-legislators-committees-current.json"],
    [congressLegislatorsFiles.committeeMembershipCurrent, "congress-legislators-committee-membership-current.json"],
  ] as const) {
    shape(file, await getFile(url, file));
  }
}

async function main(): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const now = new Date();
  if (what === "bills" || what === "both") await probeBills(now);
  if (what === "committees" || what === "both") await probeCommittees();

  await writeFile(join(outDir, "index.json"), JSON.stringify({ savedAt: now.toISOString(), what, requests, responses: index }, null, 2) + "\n");
  if (shapes.length > 0) await writeFile(join(outDir, "shapes.txt"), shapes.join("\n"));

  // The key must not be anywhere in what's uploaded.
  for (const name of await readdir(outDir)) {
    if ((await readFile(join(outDir, name), "utf8")).includes(apiKey!)) throw new Error(`${name} contains the API key; not uploading`);
  }
  console.log(`saved ${index.length} responses to ${outDir} (${requests} Congress.gov requests)`);
}

await main();

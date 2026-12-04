/**
 * Loads members, terms and party periods from congress-legislators, and builds the in-memory
 * index the vote builder uses to map voters and their caucus on a given day.
 */
import { retryOnDeadlock, type Sql } from "./db.js";
import { fetchWithRetry, userAgent } from "./http.js";
import { log } from "./log.js";
import { buildMemberData, congressLegislatorsFiles, type Legislator, type MemberData } from "./sources/congress-legislators.js";
import type { MemberIndex, PartyPeriod } from "./votes/build.js";
import type { JobContext } from "./jobs/context.js";

async function fetchJson<T>(ctx: JobContext, url: string): Promise<T> {
  const response = await fetchWithRetry(url, { headers: { "user-agent": userAgent(ctx.env.contactUrl) } }, { fetchImpl: ctx.fetchImpl, sleep: ctx.sleep });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return (await response.json()) as T;
}

export async function fetchMemberData(ctx: JobContext): Promise<MemberData> {
  const [current, historical] = await Promise.all([
    fetchJson<Legislator[]>(ctx, congressLegislatorsFiles.legislatorsCurrent),
    fetchJson<Legislator[]>(ctx, congressLegislatorsFiles.legislatorsHistorical),
  ]);
  // Current first, so a person in both files keeps the current record.
  return buildMemberData([...current, ...historical]);
}

const CHUNK = 500;

/** Upserts members and replaces their terms and party periods, in one transaction. */
export async function storeMemberData(sql: Sql, data: MemberData): Promise<void> {
  // In bioguide order, so two loads lock member rows in the same order; retried if Postgres picks
  // it as a deadlock victim against a bill write (bills/store.ts) running at the same time.
  const members = [...data.members].sort((x, y) => (x.bioguide_id < y.bioguide_id ? -1 : x.bioguide_id > y.bioguide_id ? 1 : 0));
  await retryOnDeadlock(() => storeMembersOnce(sql, { ...data, members }), {
    onRetry: (attempt, error) => log("warn", "member load hit a deadlock; trying again", { attempt, error: error instanceof Error ? error.message : String(error) }),
  });
}

async function storeMembersOnce(sql: Sql, data: MemberData): Promise<void> {
  await sql.begin(async (tx) => {
    for (let i = 0; i < data.members.length; i += CHUNK) {
      const chunk = data.members.slice(i, i + CHUNK);
      await tx`
        insert into members ${tx(chunk, "bioguide_id", "lis_id", "govtrack_id", "icpsr_id", "first_name", "last_name", "full_name")}
        on conflict (bioguide_id) do update set
          lis_id = excluded.lis_id, govtrack_id = excluded.govtrack_id, icpsr_id = excluded.icpsr_id,
          first_name = excluded.first_name, last_name = excluded.last_name, full_name = excluded.full_name,
          is_stub = false, updated_at = now()`;
    }
    const ids = data.members.map((m) => m.bioguide_id);
    await tx`delete from terms where bioguide_id = any(${ids})`;
    await tx`delete from party_periods where bioguide_id = any(${ids})`;
    for (let i = 0; i < data.terms.length; i += CHUNK) {
      const chunk = data.terms.slice(i, i + CHUNK);
      await tx`insert into terms ${tx(chunk, "bioguide_id", "chamber", "start_date", "end_date", "state", "district", "senate_class", "party", "caucus")}`;
    }
    for (let i = 0; i < data.periods.length; i += CHUNK) {
      const chunk = data.periods.slice(i, i + CHUNK);
      await tx`insert into party_periods ${tx(chunk, "bioguide_id", "start_date", "end_date", "party", "caucus")}`;
    }
  });
}

export async function loadMembers(ctx: JobContext): Promise<MemberData> {
  const data = await fetchMemberData(ctx);
  await storeMemberData(ctx.sql, data);
  const independents = data.periods.filter((p) => p.party === "Independent");
  log("info", "members loaded", {
    members: data.members.length,
    terms: data.terms.length,
    periods: data.periods.length,
    independentPeriods: independents.length,
    independentsWithoutCaucus: independents.filter((p) => !p.caucus).length,
  });
  ctx.changedTags.add("members");
  return data;
}

/**
 * Refreshes only the people in legislators-current.json (new members appear there first). One
 * file, much smaller than the historical one, and no Congress.gov requests. Their terms
 * and party periods are replaced from it; everyone else is left as the nightly load wrote them.
 * Returns how many members were written.
 */
export async function refreshCurrentMembers(ctx: JobContext): Promise<number> {
  const data = buildMemberData(await fetchJson<Legislator[]>(ctx, congressLegislatorsFiles.legislatorsCurrent));
  await storeMemberData(ctx.sql, data);
  log("info", "current members refreshed", { members: data.members.length, terms: data.terms.length });
  ctx.changedTags.add("members");
  return data.members.length;
}

export function indexFromData(data: MemberData): MemberIndex {
  const periods = new Map<string, PartyPeriod[]>();
  for (const m of data.members) periods.set(m.bioguide_id, []);
  for (const p of data.periods) periods.get(p.bioguide_id)?.push({ start: p.start_date, end: p.end_date, party: p.party, caucus: p.caucus });
  for (const list of periods.values()) list.sort((a, b) => a.start.localeCompare(b.start));
  const byLis = new Map<string, string>();
  for (const m of data.members) if (m.lis_id) byLis.set(m.lis_id, m.bioguide_id);
  return { periods, byLis };
}

/**
 * Builds the index from what's already in the database (no network). Stub members (a bill's
 * sponsor or cosponsor congress-legislators doesn't list yet, members.is_stub) are left out: a vote
 * naming one stays quarantined until the member refresh fills the real row, like any unknown voter.
 */
export async function loadMemberIndex(sql: Sql): Promise<MemberIndex> {
  const members = await sql<{ bioguide_id: string; lis_id: string | null }[]>`select bioguide_id, lis_id from members where not is_stub`;
  const periods = await sql<{ bioguide_id: string; start_date: string; end_date: string | null; party: string; caucus: string | null }[]>`
    select bioguide_id, start_date::text as start_date, end_date::text as end_date, party, caucus from party_periods`;
  return indexFromData({
    members: members.map((m) => ({ bioguide_id: m.bioguide_id, lis_id: m.lis_id, govtrack_id: null, icpsr_id: null, first_name: "", last_name: "", full_name: "" })),
    terms: [],
    periods: periods.map((p) => ({ ...p })),
  });
}

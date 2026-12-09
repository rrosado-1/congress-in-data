/**
 * The party statistics SQL (supabase/migrations/20261209000000_party_stats.sql), run in a real
 * Postgres (PGlite) with every migration applied. The views must agree with the rules the vote pages
 * already use (apps/web/lib/vote-math.ts: alignment() and brokeWithGroup()), so a vote page and the
 * party statistics never call the same roll call different things. That file is imported here as it
 * is; it's pure, with no imports of its own.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alignment, brokeWithGroup, side, type PartyTally, type Position } from "../../../apps/web/lib/vote-math";
import { PARTY_STATS_VIEWS } from "../src/party-stats.js";
import { migratedDb } from "./pglite.js";

let db: PGlite;

beforeAll(async () => {
  db = await migratedDb();
}, 120_000);

afterAll(async () => {
  await db?.close();
});

async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await db.query<Record<string, T>>(sql, params);
  return Object.values(rows[0]!)[0] as T;
}

async function refresh(): Promise<{ view_name: string; refreshed_concurrently: boolean; view_rows: number }[]> {
  return (await db.query<{ view_name: string; refreshed_concurrently: boolean; view_rows: number }>("select * from refresh_party_stats()")).rows;
}

/** A small deterministic random generator, so a failure can be replayed. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Member {
  id: string;
  party: string;
  caucus: string;
}

interface Position_ {
  vote: string;
  member: Member;
  position: Position;
}

const POSITIONS: Position[] = ["yea", "nay", "present", "not_voting"];

describe("random roll calls", () => {
  // 30 Democrats (2 of them independents), 30 Republicans (1 independent), 2 independents with no
  // caucus; 300 House roll calls, every fourth a nomination, with each party leaning one way.
  const rnd = random(20261209);
  const members: Member[] = [
    ...Array.from({ length: 30 }, (_, i) => ({ id: `Q${String(i).padStart(6, "0")}`, party: i < 2 ? "I" : "D", caucus: "D" })),
    ...Array.from({ length: 30 }, (_, i) => ({ id: `Q${String(100 + i).padStart(6, "0")}`, party: i < 1 ? "I" : "R", caucus: "R" })),
    ...Array.from({ length: 2 }, (_, i) => ({ id: `Q${String(200 + i).padStart(6, "0")}`, party: "I", caucus: "I" })),
  ];
  const votes = Array.from({ length: 300 }, (_, i) => ({ id: `h-997-1-${i + 1}`, roll: i + 1, nomination: i % 4 === 0 }));
  const positions: Position_[] = [];

  beforeAll(async () => {
    for (const m of members) await db.query("insert into members (bioguide_id, first_name, last_name, full_name) values ($1, 'Q', 'Q', 'Q')", [m.id]);
    for (const v of votes) {
      await db.query(
        `insert into votes (id, chamber, congress, session, roll_number, voted_at, nomination_ref, official_totals, source_url)
         values ($1, 'house', 997, 1, $2::int, timestamptz '2027-02-01 15:00+00' + $2::int * interval '1 hour', $3, '{}', 'https://example.test')`,
        [v.id, v.roll, v.nomination ? `PN${v.roll}` : null],
      );
      // Each group leans yea or nay on this vote; some votes are close, so ties happen too.
      const lean: Record<string, number> = { D: rnd(), R: rnd(), I: rnd() };
      for (const m of members) {
        const r = rnd();
        const position: Position = r < 0.08 ? (r < 0.04 ? "not_voting" : "present") : rnd() < lean[m.caucus]! ? "yea" : "nay";
        positions.push({ vote: v.id, member: m, position });
      }
    }
    for (let i = 0; i < positions.length; i += 2000) {
      const batch = positions.slice(i, i + 2000);
      const values = batch.map((_, j) => `($${j * 5 + 1}, $${j * 5 + 2}, $${j * 5 + 3}::text::vote_position, $${j * 5 + 3}::text, $${j * 5 + 4}, $${j * 5 + 5}, 'XX')`);
      await db.query(
        `insert into member_votes (vote_id, bioguide_id, position, raw_position, party_at_vote, caucus_at_vote, state_at_vote) values ${values.join(", ")}`,
        batch.flatMap((p) => [p.vote, p.member.id, p.position, p.member.party, p.member.caucus]),
      );
    }
    await refresh();
  }, 120_000);

  /** The vote page's party tallies for a vote, as vote_party_tallies groups them. */
  function tallies(vote: string): PartyTally[] {
    const by = new Map<string, PartyTally>();
    for (const p of positions.filter((x) => x.vote === vote)) {
      const t = by.get(p.member.caucus) ?? { caucus: p.member.caucus, yea: 0, nay: 0, present: 0, not_voting: 0, independents: 0 };
      t[p.position] += 1;
      if (p.member.party !== p.member.caucus) t.independents += 1;
      by.set(p.member.caucus, t);
    }
    return [...by.values()];
  }

  it("calls each roll call what the vote page calls it", async () => {
    const { rows } = await db.query<{ vote_id: string; alignment: string; d_side: string | null; r_side: string | null }>(
      "select vote_id, alignment, d_side::text, r_side::text from vote_party_sides where congress = 997",
    );
    expect(rows).toHaveLength(votes.length);
    const name = { unity: "party_unity", bipartisan: "bipartisan", none: "neither" } as const;
    const seen = new Set<string>();
    for (const row of rows) {
      const t = tallies(row.vote_id);
      expect(row.alignment, row.vote_id).toBe(name[alignment(t)]);
      const sideName = (caucus: string) => ({ 1: "yea", [-1]: "nay", 0: null })[side(t.find((g) => g.caucus === caucus)!)];
      expect(row.d_side, row.vote_id).toBe(sideName("D"));
      expect(row.r_side, row.vote_id).toBe(sideName("R"));
      seen.add(row.alignment);
    }
    // The random votes cover all three kinds.
    expect([...seen].sort()).toEqual(["bipartisan", "neither", "party_unity"]);
  });

  it("lists as against the party exactly those the vote page marks as breaking with it, on party unity votes", async () => {
    const expected: string[] = [];
    for (const v of votes) {
      const t = tallies(v.id);
      if (alignment(t) !== "unity") continue;
      for (const p of positions.filter((x) => x.vote === v.id)) {
        if (p.member.caucus !== "D" && p.member.caucus !== "R") continue;
        if (brokeWithGroup(p.position, t.find((g) => g.caucus === p.member.caucus))) expected.push(`${v.id}:${p.member.id}`);
      }
    }
    const { rows } = await db.query<{ k: string }>("select vote_id || ':' || bioguide_id as k from party_defections where congress = 997");
    expect(rows.map((r) => r.k).sort()).toEqual(expected.sort());
    expect(expected.length).toBeGreaterThan(100);
  });

  it("adds up each member's unity score from the same votes, split by the nomination flag", async () => {
    type Row = { bioguide_id: string; caucus: string; nomination: boolean; unity_votes: number; with_party: number; against_party: number; present: number; not_voting: number; independent: boolean };
    const { rows } = await db.query<Row>(
      "select bioguide_id, caucus, nomination, unity_votes, with_party, against_party, present, not_voting, independent from member_unity where congress = 997",
    );
    const expected = new Map<string, Omit<Row, "bioguide_id" | "caucus" | "nomination">>();
    for (const v of votes) {
      const t = tallies(v.id);
      if (alignment(t) !== "unity") continue;
      for (const p of positions.filter((x) => x.vote === v.id && (x.member.caucus === "D" || x.member.caucus === "R"))) {
        const key = `${p.member.id}:${v.nomination}`;
        const e = expected.get(key) ?? { unity_votes: 0, with_party: 0, against_party: 0, present: 0, not_voting: 0, independent: p.member.party !== p.member.caucus };
        e.unity_votes += 1;
        if (p.position === "present") e.present += 1;
        else if (p.position === "not_voting") e.not_voting += 1;
        else if (brokeWithGroup(p.position, t.find((g) => g.caucus === p.member.caucus))) e.against_party += 1;
        else e.with_party += 1;
        expected.set(key, e);
      }
    }
    expect(rows).toHaveLength(expected.size);
    for (const r of rows) {
      const { bioguide_id, caucus, nomination, ...counts } = r;
      expect(counts, `${bioguide_id}:${nomination}`).toEqual(expected.get(`${bioguide_id}:${nomination}`));
      expect(caucus).toBe(members.find((m) => m.id === bioguide_id)!.caucus);
    }
    // An independent with no caucus has no party side, so no unity score.
    expect(rows.some((r) => r.caucus === "I")).toBe(false);
  });

  it("ranks each member's most and least alike voters as a pair-by-pair count does", async () => {
    type Row = { bioguide_id: string; nomination: boolean; list: string; rank: number; other_bioguide_id: string; shared_votes: number; agreed_votes: number; compared: number; other_caucus: string; other_independent: boolean };
    const { rows } = await db.query<Row>(
      `select bioguide_id, nomination, list, rank, other_bioguide_id, shared_votes, agreed_votes, compared, other_caucus, other_independent
       from member_similarity where congress = 997 order by bioguide_id, nomination, list, rank`,
    );
    const nominationOf = new Map(votes.map((v) => [v.id, v.nomination]));
    const byMember = new Map<string, Map<string, Position>>();
    for (const p of positions) {
      const m = byMember.get(p.member.id) ?? new Map<string, Position>();
      m.set(p.vote, p.position);
      byMember.set(p.member.id, m);
    }
    const expected: Row[] = [];
    for (const nomination of [false, true]) {
      for (const a of members) {
        const pairs = members
          .filter((b) => b.id !== a.id)
          .map((b) => {
            let shared = 0;
            let agreed = 0;
            for (const [vote, pa] of byMember.get(a.id)!) {
              if (!nomination && nominationOf.get(vote)) continue;
              const pb = byMember.get(b.id)!.get(vote);
              if ((pa !== "yea" && pa !== "nay") || (pb !== "yea" && pb !== "nay")) continue;
              shared += 1;
              if (pa === pb) agreed += 1;
            }
            return { b, shared, agreed };
          })
          .filter((x) => x.shared >= 50);
        // agreed/shared compared exactly, by cross-multiplying.
        const byRate = (x: (typeof pairs)[number], y: (typeof pairs)[number]) => y.agreed * x.shared - x.agreed * y.shared;
        const tie = (x: (typeof pairs)[number], y: (typeof pairs)[number]) => y.shared - x.shared || (x.b.id < y.b.id ? -1 : 1);
        const most = [...pairs].sort((x, y) => byRate(x, y) || tie(x, y)).slice(0, 5);
        const least = [...pairs]
          .sort((x, y) => -byRate(x, y) || tie(x, y))
          .filter((x) => !most.includes(x))
          .slice(0, 5);
        const row = (list: string) => (x: (typeof pairs)[number], i: number): Row => ({
          bioguide_id: a.id,
          nomination,
          list,
          rank: i + 1,
          other_bioguide_id: x.b.id,
          shared_votes: x.shared,
          agreed_votes: x.agreed,
          compared: pairs.length,
          other_caucus: x.b.caucus,
          other_independent: x.b.party !== x.b.caucus,
        });
        expected.push(...least.map(row("least")), ...most.map(row("most")));
      }
    }
    const key = (r: Row) => `${r.bioguide_id}|${r.nomination}|${r.list}|${r.rank}`;
    expect(rows.map((r) => ({ ...r, rank: Number(r.rank) })).sort((x, y) => key(x).localeCompare(key(y)))).toEqual(expected.sort((x, y) => key(x).localeCompare(key(y))));
    // 62 members, each compared with the other 61, so both lists are full.
    expect(rows).toHaveLength(62 * 2 * 10);
  });

  it("counts every member's missed votes over the roll calls that list them", async () => {
    const { rows } = await db.query<{ bioguide_id: string; roll_calls: number; not_voting: number; nomination_not_voting: number; coverage: string }>(
      "select bioguide_id, roll_calls, not_voting, nomination_not_voting, coverage from member_missed_votes where congress = 997",
    );
    expect(rows).toHaveLength(members.length);
    for (const r of rows) {
      const mine = positions.filter((p) => p.member.id === r.bioguide_id);
      expect(r.roll_calls).toBe(votes.length);
      expect(r.not_voting).toBe(mine.filter((p) => p.position === "not_voting").length);
      expect(r.nomination_not_voting).toBe(mine.filter((p) => p.position === "not_voting" && votes.find((v) => v.id === p.vote)!.nomination).length);
      expect(r.coverage).toBe("every_roll_call");
    }
  });

  it("sums the party summaries from the views", async () => {
    const byKind = await db.query<{ nomination: boolean; roll_calls: number; party_unity_votes: number }>(
      "select nomination, roll_calls, party_unity_votes from party_vote_summary where congress = 997 order by nomination",
    );
    const unity = (nom: boolean) => votes.filter((v) => v.nomination === nom && alignment(tallies(v.id)) === "unity").length;
    expect(byKind.rows).toEqual([
      { nomination: false, roll_calls: 225, party_unity_votes: unity(false) },
      { nomination: true, roll_calls: 75, party_unity_votes: unity(true) },
    ]);
    const pooled = await one<number>(
      "select sum(with_party) from party_unity_totals where congress = 997 and caucus = 'D'",
    );
    expect(Number(pooled)).toBe(Number(await one("select sum(with_party) from member_unity where congress = 997 and caucus = 'D'")));
  });
});

describe("what the statistics leave out", () => {
  beforeAll(async () => {
    await db.exec(`
      insert into members (bioguide_id, first_name, last_name, full_name) values ('X000001', 'X', 'X', 'X'), ('X000002', 'X', 'X', 'X');
      insert into votes (id, chamber, congress, session, roll_number, voted_at, official_totals, status, kind, source_url) values
        ('h-996-1-1', 'house', 996, 1, 1, '2025-01-03 18:00+00', '{}', 'published', 'election', 'https://example.test'),
        ('h-996-1-2', 'house', 996, 1, 2, '2025-01-04 18:00+00', '{}', 'quarantined', 'roll_call', 'https://example.test'),
        ('h-996-1-3', 'house', 996, 1, 3, '2025-01-05 18:00+00', '{}', 'published', 'roll_call', 'https://example.test'),
        ('h-995-1-1', 'house', 995, 1, 1, '2025-01-05 18:00+00', '{}', 'published', 'roll_call', 'https://example.test');
      insert into member_votes (vote_id, bioguide_id, position, raw_position, party_at_vote, caucus_at_vote, state_at_vote) values
        ('h-996-1-2', 'X000001', 'yea', 'Yea', 'D', 'D', 'XX'), ('h-996-1-2', 'X000002', 'nay', 'Nay', 'R', 'R', 'XX'),
        ('h-996-1-3', 'X000001', 'yea', 'Yea', 'D', 'D', 'XX'), ('h-996-1-3', 'X000002', 'nay', 'Nay', 'R', 'R', 'XX'),
        ('h-995-1-1', 'X000001', 'not_voting', 'Not Voting', 'D', 'D', 'XX');
      insert into election_votes (vote_id, bioguide_id, candidate, party_at_vote, caucus_at_vote, state_at_vote) values
        ('h-996-1-1', 'X000001', 'Jeffries', 'D', 'D', 'XX'), ('h-996-1-1', 'X000002', 'Not Voting', 'R', 'R', 'XX');
    `);
    await refresh();
  });

  it("leaves out Speaker elections and quarantined roll calls", async () => {
    expect(await one("select string_agg(vote_id, ',' order by vote_id) from vote_party_sides where congress = 996")).toBe("h-996-1-3");
    expect(await one("select roll_calls from member_missed_votes where congress = 996 and bioguide_id = 'X000002'")).toBe(1);
  });

  it("keeps each Congress apart", async () => {
    const { rows } = await db.query<{ congress: number; roll_calls: number; not_voting: number }>(
      "select congress, roll_calls, not_voting from member_missed_votes where bioguide_id = 'X000001' order by congress",
    );
    expect(rows).toEqual([
      { congress: 995, roll_calls: 1, not_voting: 1 },
      { congress: 996, roll_calls: 1, not_voting: 0 },
    ]);
  });
});

describe("vote similarity's minimum", () => {
  it("compares a pair only from 50 shared yea-or-nay votes, and never across chambers", async () => {
    // W000001 votes on all 60 roll calls; W000002 on the first 50 (yea or nay), W000003 on 49 of
    // them plus present on the rest; W000004 sits in the Senate and votes the same way on its own.
    for (const id of ["W000001", "W000002", "W000003", "W000004"]) {
      await db.query("insert into members (bioguide_id, first_name, last_name, full_name) values ($1, 'W', 'W', 'W')", [id]);
    }
    for (let i = 1; i <= 60; i++) {
      for (const chamber of ["house", "senate"]) {
        const id = `${chamber[0]}-994-1-${i}`;
        await db.query(
          `insert into votes (id, chamber, congress, session, roll_number, voted_at, official_totals, source_url)
           values ($1, $2::text::chamber, 994, 1, $3::int, timestamptz '2025-02-01 15:00+00' + $3::int * interval '1 hour', '{}', 'https://example.test')`,
          [id, chamber, i],
        );
      }
      const pos = i % 2 ? "yea" : "nay";
      const rows: [string, string, string][] = [
        [`h-994-1-${i}`, "W000001", pos],
        [`h-994-1-${i}`, "W000002", i <= 50 ? pos : "not_voting"],
        [`h-994-1-${i}`, "W000003", i <= 49 ? pos : "present"],
        [`s-994-1-${i}`, "W000004", pos],
      ];
      for (const [vote, member, position] of rows) {
        await db.query(
          "insert into member_votes (vote_id, bioguide_id, position, raw_position, party_at_vote, caucus_at_vote, state_at_vote) values ($1, $2, $3::text::vote_position, $3, 'D', 'D', 'XX')",
          [vote, member, position],
        );
      }
    }
    await refresh();
    const { rows } = await db.query<{ bioguide_id: string; other_bioguide_id: string; shared_votes: number; compared: number }>(
      "select bioguide_id, other_bioguide_id, shared_votes, compared from member_similarity where congress = 994 and not nomination order by 1, 2",
    );
    expect(rows).toEqual([
      { bioguide_id: "W000001", other_bioguide_id: "W000002", shared_votes: 50, compared: 1 },
      { bioguide_id: "W000002", other_bioguide_id: "W000001", shared_votes: 50, compared: 1 },
    ]);
  });
});

describe("the refresh", () => {
  it("can't be concurrent until a view has been filled once, then always is", async () => {
    for (const v of [...PARTY_STATS_VIEWS].reverse()) await db.exec(`refresh materialized view ${v} with no data`);
    await expect(db.query("select count(*) from member_unity")).rejects.toThrow(/has not been populated/);
    const first = await refresh();
    expect(first.map((r) => [r.view_name, r.refreshed_concurrently])).toEqual(PARTY_STATS_VIEWS.map((v) => [v, false]));
    const second = await refresh();
    expect(second.map((r) => [r.view_name, r.refreshed_concurrently])).toEqual(PARTY_STATS_VIEWS.map((v) => [v, true]));
    expect(second.map((r) => Number(r.view_rows))).toEqual(first.map((r) => Number(r.view_rows)));
  });

  it("is the sync's alone; visitors may only read", async () => {
    try {
      await db.exec("set role anon");
      for (const v of [...PARTY_STATS_VIEWS, "party_vote_summary", "party_unity_totals"]) {
        expect(Number(await one(`select count(*) from ${v}`)), v).toBeGreaterThan(0);
      }
      await expect(db.query("select * from refresh_party_stats()")).rejects.toThrow(/permission denied/);
      await expect(db.query("refresh materialized view member_unity")).rejects.toThrow(/must be owner|permission denied/);
      await expect(db.query("delete from party_defections")).rejects.toThrow(/permission denied|cannot change materialized view/);
    } finally {
      await db.exec("reset role");
    }
    for (const role of ["anon", "authenticated"]) {
      for (const v of PARTY_STATS_VIEWS) {
        expect(await one(`select has_table_privilege('${role}', '${v}', 'MAINTAIN')`), `${role} ${v}`).toBe(false);
        expect(await one(`select has_table_privilege('${role}', '${v}', 'SELECT')`), `${role} ${v}`).toBe(true);
      }
    }
  });
});

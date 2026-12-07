/**
 * Where the committees step sits in the nightly job: right after members load, before the votes,
 * and a failure there (recorded by the step itself) doesn't stop the rest of the night. The other
 * steps are stubbed; each is tested on its own elsewhere.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunStoppedError } from "../src/budget.js";
import type { JobContext } from "../src/jobs/context.js";

const calls: string[] = [];

vi.mock("../src/sync-runs.js", () => ({ failStaleRuns: vi.fn(async () => []) }));
vi.mock("../src/guard.js", async (original) => ({ ...(await original<typeof import("../src/guard.js")>()), databaseSizeBytes: vi.fn(async () => 1) }));
vi.mock("../src/members.js", () => ({
  loadMembers: vi.fn(async () => {
    calls.push("members");
    return { members: [], terms: [], periods: [] };
  }),
  indexFromData: vi.fn(() => ({ periods: new Map(), byLis: new Map() })),
}));
vi.mock("../src/committees/run.js", () => ({ runCommittees: vi.fn() }));
vi.mock("../src/member-photos.js", () => ({ runMemberPhotos: vi.fn(async () => void calls.push("photos")) }));
vi.mock("../src/jobs/votes.js", () => ({ reconcileVotes: vi.fn(async () => void calls.push("votes")) }));
vi.mock("../src/bills/link.js", () => ({ linkVotesToBills: vi.fn(async () => void calls.push("links")) }));
vi.mock("../src/bills/status-run.js", () => ({
  recomputeForRun: vi.fn(async () => void calls.push("status")),
  healUnstagedForRun: vi.fn(async () => void calls.push("heal")),
  checkLaws: vi.fn(async () => void calls.push("laws")),
}));
vi.mock("../src/bills/api.js", () => ({ createBillApi: vi.fn(() => ({})) }));

const { runNightly } = await import("../src/jobs/nightly.js");
const { runCommittees } = await import("../src/committees/run.js");
const { healUnstagedForRun } = await import("../src/bills/status-run.js");

const ctx = () =>
  ({ summary: {}, guard: { sizeLimitBytes: 1 }, now: () => new Date("2026-12-03T08:17:00Z"), sql: {} }) as unknown as JobContext;

describe("the nightly job's committees step", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("runs right after members load, before the votes", async () => {
    vi.mocked(runCommittees).mockImplementation(async () => {
      calls.push("committees");
      return null;
    });
    await runNightly(ctx());
    expect(calls).toEqual(["members", "committees", "photos", "votes", "links", "status", "heal", "laws"]);
  });

  it("lets the night carry on when the step failed (it records the failure itself)", async () => {
    vi.mocked(runCommittees).mockImplementation(async (c) => {
      calls.push("committees");
      c.summary.committees = { error: "HTTP 500" };
      return null;
    });
    const c = ctx();
    await expect(runNightly(c)).resolves.toEqual({});
    expect(c.summary.committees).toEqual({ error: "HTTP 500" });
    expect(calls).toContain("votes");
  });

  it("ends the run on a clean stop, like every other step", async () => {
    vi.mocked(runCommittees).mockRejectedValue(new RunStoppedError("request_budget", "spent"));
    await expect(runNightly(ctx())).rejects.toBeInstanceOf(RunStoppedError);
    expect(calls).toEqual(["members"]);
  });
});

describe("the nightly job's stage self-heal", () => {
  beforeEach(() => {
    calls.length = 0;
    vi.mocked(runCommittees).mockResolvedValue(null);
  });

  it("records a failure and goes on to the law check", async () => {
    vi.mocked(healUnstagedForRun).mockRejectedValueOnce(new Error("deadlock detected"));
    const c = ctx();
    await expect(runNightly(c)).resolves.toEqual({});
    expect(c.summary.stage_heal).toEqual({ error: "deadlock detected" });
    expect(calls).toEqual(["members", "photos", "votes", "links", "status", "laws"]);
  });

  it("ends the run on a clean stop, like every other step", async () => {
    vi.mocked(healUnstagedForRun).mockRejectedValueOnce(new RunStoppedError("time_limit", "out of time"));
    await expect(runNightly(ctx())).rejects.toBeInstanceOf(RunStoppedError);
    expect(calls).not.toContain("laws");
  });
});

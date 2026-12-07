import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RunStoppedError } from "../src/budget.js";
import { isNoAnswerError } from "../src/http.js";
import { sourceUnreachableStop } from "../src/jobs/backfill.js";
import { runOutcome } from "../src/outcome.js";

// A server that accepts the connection and never answers, like Congress.gov on Dec 7, 2026.
let silent: Server;
let silentUrl: string;
beforeAll(async () => {
  silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  silentUrl = `http://127.0.0.1:${(silent.address() as AddressInfo).port}/`;
});
afterAll(() => {
  silent.closeAllConnections();
  silent.close();
});

async function thrownBy(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("isNoAnswerError", () => {
  it("is true for a request cut by its timeout", async () => {
    const error = await thrownBy(fetch(silentUrl, { signal: AbortSignal.timeout(50) }));
    expect((error as Error).message).toBe("The operation was aborted due to timeout");
    expect(isNoAnswerError(error)).toBe(true);
  });

  it("is true for a network failure", async () => {
    // Nothing listens on a port that was just freed.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const error = await thrownBy(fetch(`http://127.0.0.1:${port}/`));
    expect(isNoAnswerError(error)).toBe(true);
  });

  it("is false for clean stops, other errors and non-errors", () => {
    expect(isNoAnswerError(new RunStoppedError("time_limit", "reached the step's time limit"))).toBe(false);
    expect(isNoAnswerError(new Error("Congress.gov answered 404"))).toBe(false);
    expect(isNoAnswerError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isNoAnswerError("The operation was aborted due to timeout")).toBe(false);
  });
});

describe("sourceUnreachableStop", () => {
  it("turns a request with no answer into a resumable partial run", async () => {
    const stop = sourceUnreachableStop(await thrownBy(fetch(silentUrl, { signal: AbortSignal.timeout(50) })));
    expect(stop).toBeInstanceOf(RunStoppedError);
    expect(runOutcome({ thrown: stop, budgetRemaining: 10, fetchFailures: [] })).toMatchObject({
      status: "partial",
      stopReason: "source_unreachable",
    });
  });

  it("passes every other error on unchanged, so it still fails the run", () => {
    const other = new Error("duplicate key value violates unique constraint");
    expect(sourceUnreachableStop(other)).toBe(other);
    expect(runOutcome({ thrown: sourceUnreachableStop(other), budgetRemaining: 10, fetchFailures: [] })).toMatchObject({ status: "failed" });
    const clean = new RunStoppedError("size_limit", "database is over the limit");
    expect(sourceUnreachableStop(clean)).toBe(clean);
  });
});

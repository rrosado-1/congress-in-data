import { describe, expect, it } from "vitest";
import { isRetryableTransactionError, retryOnDeadlock } from "../src/db.js";

const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" });
const noSleep = async () => {};

describe("retryOnDeadlock", () => {
  it("runs the transaction again after a deadlock, and returns its result", async () => {
    let calls = 0;
    const retries: number[] = [];
    const result = await retryOnDeadlock(
      async () => {
        calls += 1;
        if (calls === 1) throw deadlock;
        return "written";
      },
      { sleep: noSleep, onRetry: (attempt) => retries.push(attempt) },
    );
    expect(result).toBe("written");
    expect(calls).toBe(2);
    expect(retries).toEqual([1]);
  });

  it("gives up after the last attempt and throws the deadlock", async () => {
    let calls = 0;
    await expect(
      retryOnDeadlock(async () => {
        calls += 1;
        throw deadlock;
      }, { attempts: 3, sleep: noSleep }),
    ).rejects.toThrow(/deadlock/);
    expect(calls).toBe(3);
  });

  it("doesn't retry any other error", async () => {
    let calls = 0;
    await expect(
      retryOnDeadlock(async () => {
        calls += 1;
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }, { sleep: noSleep }),
    ).rejects.toThrow(/duplicate key/);
    expect(calls).toBe(1);
  });

  it("knows the retryable codes", () => {
    expect(isRetryableTransactionError(deadlock)).toBe(true);
    expect(isRetryableTransactionError({ code: "40001" })).toBe(true);
    expect(isRetryableTransactionError(new Error("x"))).toBe(false);
    expect(isRetryableTransactionError(null)).toBe(false);
  });
});

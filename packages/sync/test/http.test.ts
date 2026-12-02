import { describe, expect, it, vi } from "vitest";
import { BudgetExhaustedError, RequestBudget } from "../src/budget.js";
import { createCongressGovClient, prepareRequest } from "../src/congress-gov/client.js";
import { Throttle, backoffDelay, fetchWithRetry } from "../src/http.js";

const noSleep = async () => {};

describe("fetchWithRetry", () => {
  it("retries 429 and 5xx, then returns the success", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const response = await fetchWithRetry("https://example.test", {}, { fetchImpl, sleep: noSleep });
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not retry other 4xx", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    const response = await fetchWithRetry("https://example.test", {}, { fetchImpl, sleep: noSleep });
    expect(response.status).toBe(404);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("gives up after the retry limit", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 500 }));
    const response = await fetchWithRetry("https://example.test", {}, { fetchImpl, sleep: noSleep, retries: 2 });
    expect(response.status).toBe(500);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("honors Retry-After seconds", () => {
    expect(backoffDelay(0, 1000, 60_000, "7")).toBe(7000);
    expect(backoffDelay(0, 1000, 60_000, "600")).toBe(60_000);
  });
});

describe("Throttle", () => {
  it("spaces calls by the interval", async () => {
    let now = 0;
    const waits: number[] = [];
    const throttle = new Throttle(1000, async (ms) => void waits.push(ms), () => now);
    await throttle.wait();
    await throttle.wait();
    now = 1500;
    await throttle.wait();
    expect(waits).toEqual([1000, 500]);
  });
});

describe("RequestBudget", () => {
  it("throws once spent", async () => {
    const budget = new RequestBudget(2);
    await budget.take();
    await budget.take();
    expect(budget.remaining).toBe(0);
    await expect(budget.take()).rejects.toThrow(BudgetExhaustedError);
  });
});

describe("Congress.gov client", () => {
  it("adds format=json and moves the key into a header", () => {
    const request = prepareRequest(new Request("https://api.congress.gov/v3/bill?api_key=leak&limit=250"), "KEY");
    const url = new URL(request.url);
    expect(url.searchParams.get("format")).toBe("json");
    expect(url.searchParams.has("api_key")).toBe(false);
    expect(url.searchParams.get("limit")).toBe("250");
    expect(request.headers.get("x-api-key")).toBe("KEY");
  });

  it("counts every attempt against the budget", async () => {
    const budget = new RequestBudget(10);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ congress: { number: 119 } }));
    const client = createCongressGovClient({ apiKey: "KEY", budget, retry: { fetchImpl, sleep: noSleep } });
    const { data, response } = await client.GET("/congress/current");
    expect(response.status).toBe(200);
    expect(data).toEqual({ congress: { number: 119 } });
    expect(budget.requestsUsed).toBe(2);
    const sent = fetchImpl.mock.calls[0]![0] as Request;
    expect(new URL(sent.url).pathname).toBe("/v3/congress/current");
    expect(sent.headers.get("x-api-key")).toBe("KEY");
  });

  it("stops at once when the budget is spent, without retrying", async () => {
    const budget = new RequestBudget(0);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}));
    const sleep = vi.fn(noSleep);
    const client = createCongressGovClient({ apiKey: "KEY", budget, retry: { fetchImpl, sleep } });
    await expect(client.GET("/congress/current")).rejects.toThrow(BudgetExhaustedError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("types path parameters from the generated schema", async () => {
    const budget = new RequestBudget(1);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}));
    const client = createCongressGovClient({ apiKey: "KEY", budget, retry: { fetchImpl, sleep: noSleep } });
    await client.GET("/house-vote/{congress}/{session}/{voteNumber}/members", {
      params: { path: { congress: 119, session: 1, voteNumber: 17 }, query: { limit: 250 } },
    });
    const sent = fetchImpl.mock.calls[0]![0] as Request;
    expect(new URL(sent.url).pathname).toBe("/v3/house-vote/119/1/17/members");
  });
});

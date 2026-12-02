/**
 * Typed Congress.gov API v3 client.
 *
 * Types are generated from the official OpenAPI spec (openapi/congress-gov.openapi.json)
 * into ./schema.ts by `npm run generate:api`. Don't edit schema.ts by hand.
 *
 * Every request:
 * - sends format=json (the API now defaults to XML),
 * - sends the key in the X-Api-Key header, so it never appears in logged URLs,
 * - counts against a RequestBudget (per-run ceiling and the shared hourly ledger; 5,000/hour per key),
 * - retries 429 and 5xx with exponential backoff,
 * - gives up on an attempt after REQUEST_TIMEOUT_MS (a hung connection is retried like a network
 *   error, then fails that request), so a stuck response can't hold a run. The clock starts when
 *   the request is sent, after the budget and any beforeAttempt wait (the bill sync's 429 pause);
 * - with a deadline, starts no attempt past it and cuts the one in flight at it, with a clean stop
 *   (RunStoppedError "time_limit") rather than a failure.
 */
import createClient from "openapi-fetch";
import { RequestBudget, RunStoppedError } from "../budget.js";
import { fetchWithRetry, type RetryOptions } from "../http.js";
import type { paths } from "./schema.js";

export const CONGRESS_GOV_BASE_URL = "https://api.congress.gov/v3";

/** Congress.gov allows up to 250 items per page (default 20). */
export const MAX_PAGE_SIZE = 250;

/** Each attempt, headers and body, is aborted after this long. */
export const REQUEST_TIMEOUT_MS = 60_000;

export interface CongressGovClientOptions {
  apiKey: string;
  budget: RequestBudget;
  baseUrl?: string;
  retry?: RetryOptions;
  /** Per-attempt timeout (REQUEST_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Awaited before each attempt, after the budget is taken and before the timeout starts. */
  beforeAttempt?: () => Promise<void>;
  /** No attempt is started at or after `at` (epoch ms on `now`), and one in flight is cut there. */
  deadline?: { at: number; now: () => number };
}

export function createCongressGovClient({
  apiKey,
  budget,
  baseUrl = CONGRESS_GOV_BASE_URL,
  retry,
  timeoutMs = REQUEST_TIMEOUT_MS,
  beforeAttempt,
  deadline,
}: CongressGovClientOptions) {
  const baseFetch = retry?.fetchImpl ?? fetch;
  const left = () => (deadline ? deadline.at - deadline.now() : Number.POSITIVE_INFINITY);
  const stopAtDeadline = () => {
    if (left() <= 0) throw new RunStoppedError("time_limit", "reached the step's time limit; the next run picks up where it stopped");
  };
  const countedFetch: typeof fetch = async (input, init) => {
    stopAtDeadline();
    await budget.take();
    await beforeAttempt?.();
    stopAtDeadline();
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, left())));
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try {
      return await baseFetch(input, { ...init, signal });
    } catch (error) {
      // Cut at the deadline: a clean stop, which fetchWithRetry passes on without retrying.
      stopAtDeadline();
      throw error;
    }
  };

  return createClient<paths>({
    baseUrl,
    fetch: (request: Request) => fetchWithRetry(prepareRequest(request, apiKey), {}, { ...retry, fetchImpl: countedFetch }),
  });
}

export type CongressGovClient = ReturnType<typeof createCongressGovClient>;

export function prepareRequest(request: Request, apiKey: string): Request {
  const url = new URL(request.url);
  if (!url.searchParams.has("format")) url.searchParams.set("format", "json");
  url.searchParams.delete("api_key");
  const headers = new Headers(request.headers);
  headers.set("X-Api-Key", apiKey);
  headers.set("Accept", "application/json");
  return new Request(url, { method: request.method, headers, body: request.body, signal: request.signal });
}

/**
 * Removes api_key query parameters from a URL, or from every URL in a text (a saved response),
 * keeping the other parameters. The sync sends the key as a header, but anything saved for people
 * to read goes through this too.
 */
export function stripApiKey(text: string): string {
  // "?api_key=x&a" -> "?a", "&api_key=x&a" -> "&a", "?a&api_key=x" -> "?a", "?api_key=x" -> "".
  return text.replace(/([?&])api_key=[^&#"'\s]*(&?)/gi, (_, sep: string, next: string) => (next ? sep : ""));
}

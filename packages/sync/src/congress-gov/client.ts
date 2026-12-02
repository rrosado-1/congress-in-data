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
 * - retries 429 and 5xx with exponential backoff.
 */
import createClient from "openapi-fetch";
import { RequestBudget } from "../budget.js";
import { fetchWithRetry, type RetryOptions } from "../http.js";
import type { paths } from "./schema.js";

export const CONGRESS_GOV_BASE_URL = "https://api.congress.gov/v3";

/** Congress.gov allows up to 250 items per page (default 20). */
export const MAX_PAGE_SIZE = 250;

export interface CongressGovClientOptions {
  apiKey: string;
  budget: RequestBudget;
  baseUrl?: string;
  retry?: RetryOptions;
}

export function createCongressGovClient({ apiKey, budget, baseUrl = CONGRESS_GOV_BASE_URL, retry }: CongressGovClientOptions) {
  const baseFetch = retry?.fetchImpl ?? fetch;
  const countedFetch: typeof fetch = async (input, init) => {
    await budget.take();
    return baseFetch(input, init);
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

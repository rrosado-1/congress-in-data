/**
 * Fetch with retries for transient failures (429 and 5xx), honoring Retry-After.
 */
import { RunStoppedError } from "./budget.js";

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * True for a request that got no answer: an attempt cut by its timeout (TimeoutError), a network
 * failure (undici's TypeError "fetch failed"), or a connection dropped mid-answer (undici's
 * TypeError "terminated"). Not an HTTP error status, and not a clean stop.
 */
export function isNoAnswerError(error: unknown): boolean {
  if (error instanceof RunStoppedError || !(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  return error instanceof TypeError && /^(fetch failed|terminated)$/i.test(error.message);
}

export function backoffDelay(attempt: number, baseDelayMs: number, maxDelayMs: number, retryAfter?: string | null): number {
  const seconds = retryAfter ? Number(retryAfter) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, maxDelayMs);
  const exponential = baseDelayMs * 2 ** attempt;
  const jitter = Math.random() * baseDelayMs;
  return Math.min(exponential + jitter, maxDelayMs);
}

export async function fetchWithRetry(input: Request | string | URL, init: RequestInit = {}, options: RetryOptions = {}): Promise<Response> {
  const { retries = 4, baseDelayMs = 1_000, maxDelayMs = 60_000, sleep = defaultSleep, fetchImpl = fetch } = options;

  for (let attempt = 0; ; attempt++) {
    const request = input instanceof Request ? input.clone() : input;
    try {
      const response = await fetchImpl(request, init);
      if (!isRetryableStatus(response.status) || attempt >= retries) return response;
      await response.body?.cancel();
      await sleep(backoffDelay(attempt, baseDelayMs, maxDelayMs, response.headers.get("retry-after")));
    } catch (error) {
      // A spent request budget isn't a network blip: stop at once instead of backing off.
      if (error instanceof RunStoppedError || attempt >= retries) throw error;
      await sleep(backoffDelay(attempt, baseDelayMs, maxDelayMs));
    }
  }
}

/**
 * Spaces requests to a host to at most one per `intervalMs`.
 * Used for senate.gov and clerk.house.gov, which have no API key or published limit.
 */
export class Throttle {
  private next = 0;

  constructor(
    private readonly intervalMs: number,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
    private readonly now: () => number = Date.now,
  ) {}

  async wait(): Promise<void> {
    const now = this.now();
    const start = Math.max(now, this.next);
    this.next = start + this.intervalMs;
    if (start > now) await this.sleep(start - now);
  }
}

export function userAgent(contactUrl: string): string {
  return `congress-in-data-sync/0.1 (+${contactUrl})`;
}

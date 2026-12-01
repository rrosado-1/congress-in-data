/**
 * Counts Congress.gov API requests against the hourly key quota (5,000/hour).
 * Runs stop cleanly when the budget is spent rather than hitting 429s.
 */
export class RequestBudget {
  private used = 0;

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer");
  }

  get requestsUsed(): number {
    return this.used;
  }

  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  /** Reserve one request. Throws BudgetExhaustedError when none are left. */
  take(): void {
    if (this.used >= this.limit) throw new BudgetExhaustedError(this.limit);
    this.used += 1;
  }
}

export class BudgetExhaustedError extends Error {
  constructor(readonly limit: number) {
    super(`Request budget of ${limit} is spent`);
    this.name = "BudgetExhaustedError";
  }
}

/**
 * Which Congress is in session, for the site's defaults. Same rule as the sync's currentCongress()
 * (packages/sync/src/normalize.ts): a new Congress starts January 3 of odd years, counted from
 * midnight UTC that day, and the first Congress met in 1789.
 */
export function currentCongress(date: Date = new Date()): number {
  const beforeJan3 = date.getUTCMonth() === 0 && date.getUTCDate() < 3;
  const year = date.getUTCFullYear() - (beforeJan3 ? 1 : 0);
  return Math.floor((year - 1789) / 2) + 1;
}

/** The earliest Congress the site holds votes for. */
export const FIRST_CONGRESS = 119;

/** The Congresses the votes list offers, newest first: the 119th through the current one. */
export function congressChoices(date: Date = new Date()): number[] {
  const out: number[] = [];
  for (let c = Math.max(currentCongress(date), FIRST_CONGRESS); c >= FIRST_CONGRESS; c--) out.push(c);
  return out;
}

/** A ?congress= value, if it names one of the choices; otherwise the current Congress. */
export function pickCongress(value: unknown, date: Date = new Date()): number {
  const choices = congressChoices(date);
  const n = typeof value === "string" && /^\d{1,3}$/.test(value) ? Number(value) : NaN;
  return choices.includes(n) ? n : choices[0]!;
}

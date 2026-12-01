/**
 * Both chambers publish vote times as Eastern wall-clock time with no offset.
 * Converts them to UTC instants, handling daylight saving through Intl.
 */
const ZONE = "America/New_York";

const wallFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function wallClockMs(instant: number): number {
  const parts = Object.fromEntries(wallFormat.formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  return Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
}

/** UTC Date for a wall-clock time in America/New_York (month is 1-12). */
export function easternToUtc(year: number, month: number, day: number, hour = 0, minute = 0): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target + 5 * 3600_000; // EST first guess
  for (let i = 0; i < 3; i++) {
    const diff = target - wallClockMs(guess);
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

/** YYYY-MM-DD of an instant in Eastern time (the calendar day the vote happened on). */
export function easternDate(instant: Date): string {
  return new Date(wallClockMs(instant.getTime())).toISOString().slice(0, 10);
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

export function monthNumber(name: string): number {
  const n = MONTHS[name.trim().slice(0, 3).toLowerCase()];
  if (!n) throw new Error(`unknown month: ${name}`);
  return n;
}

/** "1:05 PM" or "13:05" -> [13, 5] */
export function parseClock(value: string): [number, number] {
  const m = value.trim().match(/^(\d{1,2}):(\d{2})\s*([AP]M)?$/i);
  if (!m) throw new Error(`unrecognized time: ${value}`);
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  const ampm = m[3]?.toUpperCase();
  if (ampm === "PM" && hour < 12) hour += 12;
  if (ampm === "AM" && hour === 12) hour = 0;
  return [hour, minute];
}

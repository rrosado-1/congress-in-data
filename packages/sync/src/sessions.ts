/**
 * Which sessions the vote syncs cover, from the date. Pure, so the rollover can be rehearsed
 * with any clock.
 *
 * A new Congress starts on January 3 of odd years and the second session on January 3 of even
 * years (currentCongress() switches at midnight UTC that day). For OVERLAP_DAYS after that
 * boundary, the syncs cover the outgoing session as well as the incoming one in each chamber, so
 * late corrections to the outgoing session's last votes still land, and a vote held on the
 * morning of January 3, before the new Congress convenes at noon, is still found.
 *
 * Which session a vote belongs to always comes from its own source file (the Clerk's
 * <congress>/<session>, senate.gov's <congress>/<session>), never from this clock: the plan only
 * decides which indexes to read.
 */
import { currentCongress, sessionYear } from "./normalize.js";
import { easternDate } from "./time.js";

export const OVERLAP_DAYS = 7;
const DAY = 24 * 3600_000;

export interface SessionRef {
  congress: number;
  session: number;
}

export interface PlannedSession extends SessionRef {
  /** Calendar year the session started in (the Clerk's evs/{year} directory). */
  year: number;
  /** True for the session that just ended, covered only during the overlap week. */
  outgoing: boolean;
}

export interface VotePlan {
  /** Sessions to read, incoming (current) first. */
  sessions: PlannedSession[];
  /**
   * The Clerk's year directories to walk, newest first: the sessions' years, plus the calendar
   * year in Eastern time when it has already turned (January 1 and 2) and the session hasn't.
   * Roll numbers start over in each directory.
   */
  houseYears: number[];
  /** Within OVERLAP_DAYS after the start of the current session. */
  overlap: boolean;
  /** When the current session started (January 3, midnight UTC, as currentCongress() counts it). */
  sessionStart: Date;
}

export function previousSession({ congress, session }: SessionRef): SessionRef {
  return session > 1 ? { congress, session: session - 1 } : { congress: congress - 1, session: 2 };
}

export function nextSession({ congress, session }: SessionRef): SessionRef {
  return session < 2 ? { congress, session: session + 1 } : { congress: congress + 1, session: 1 };
}

export function sessionLabel({ congress, session }: SessionRef): string {
  return `${congress}-${session}`;
}

export function planVoteSync(now: Date): VotePlan {
  const current = currentCongress(now);
  const sessionStart = new Date(Date.UTC(current.year, 0, 3));
  const overlap = now.getTime() < sessionStart.getTime() + OVERLAP_DAYS * DAY;
  const sessions: PlannedSession[] = [{ congress: current.congress, session: current.session, year: current.year, outgoing: false }];
  if (overlap) {
    const prev = previousSession(current);
    sessions.push({ ...prev, year: sessionYear(prev.congress, prev.session), outgoing: true });
  }
  const years = new Set<number>([Number(easternDate(now).slice(0, 4)), ...sessions.map((s) => s.year)]);
  return { sessions, houseYears: [...years].sort((a, b) => b - a), overlap, sessionStart };
}

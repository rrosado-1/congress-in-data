import type { Outcome } from "@/lib/vote-math";

const WORDS: Record<Outcome, string> = { pass: "This vote passed", fail: "This vote failed" };
const ELECTION_WORDS: Record<Outcome, string> = { pass: "A Speaker was elected", fail: "Nobody was elected" };

/**
 * A small check (passed) or X (failed) beside a vote's result. The two differ in shape as well as
 * colour. It always sits next to the result in words, so screen readers skip it; the tooltip
 * says what it means. It marks the vote's outcome, not how any member voted.
 */
export function ResultMark({ outcome, election = false }: { outcome: Outcome | null; election?: boolean }) {
  if (!outcome) return null;
  const title = (election ? ELECTION_WORDS : WORDS)[outcome];
  return (
    <i className="rmark" data-o={outcome} title={title} aria-hidden="true">
      <svg viewBox="0 0 16 16">
        {outcome === "pass" ? <path d="M4.2 8.4l2.5 2.5 5.1-5.6" /> : <path d="M5.2 5.2l5.6 5.6M10.8 5.2l-5.6 5.6" />}
      </svg>
    </i>
  );
}

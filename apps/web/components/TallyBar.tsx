import { groupColor, type PartyTally, type PassMark } from "@/lib/vote-math";

/**
 * Thin bar: yeas by party in full colour, then nays by party faded. With `mark`, a yellow line
 * shows how many yeas the vote needed to pass; the line's meaning is read out in its label.
 */
export function TallyBar({ groups, mark }: { groups: PartyTally[]; mark?: PassMark | null }) {
  const bar = (
    <div className="tally" aria-hidden="true">
      {groups.map((g) => (
        <i key={`y${g.caucus}`} style={{ flex: g.yea, background: groupColor(g.caucus) }} />
      ))}
      {groups.map((g) => (
        <i key={`n${g.caucus}`} style={{ flex: g.nay, background: `color-mix(in srgb, ${groupColor(g.caucus)} 35%, var(--bg))` }} />
      ))}
    </div>
  );
  if (!mark) return bar;
  const pct = (mark.at * 100).toFixed(2);
  return (
    <div className="tally-wrap" role="img" aria-label={mark.label} title={mark.label}>
      {bar}
      <b className="pass" style={{ left: `min(calc(${pct}% - 1px), calc(100% - 2px))` }} />
    </div>
  );
}

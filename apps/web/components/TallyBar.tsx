import { groupColor, type PartyTally } from "@/lib/vote-math";

/** Thin bar: yeas by party in full colour, then nays by party faded. */
export function TallyBar({ groups }: { groups: PartyTally[] }) {
  return (
    <div className="tally" aria-hidden="true">
      {groups.map((g) => (
        <i key={`y${g.caucus}`} style={{ flex: g.yea, background: groupColor(g.caucus) }} />
      ))}
      {groups.map((g) => (
        <i key={`n${g.caucus}`} style={{ flex: g.nay, background: `color-mix(in srgb, ${groupColor(g.caucus)} 35%, var(--bg))` }} />
      ))}
    </div>
  );
}

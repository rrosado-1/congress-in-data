import { groupColor, groupName, type PartyTally, type PassMark } from "@/lib/vote-math";

/** "Yeas: Democrats 27, Republicans 210. Nays: Democrats 180, Republicans 0." for a bar's tooltip and screen readers. */
export function tallyWords(groups: readonly PartyTally[]): string {
  const part = (key: "yea" | "nay") => groups.map((g) => `${groupName(g.caucus)} ${g[key].toLocaleString("en-US")}`).join(", ");
  return `Yeas: ${part("yea")}. Nays: ${part("nay")}.`;
}

/**
 * Thin bar: yeas by party in full colour, then nays by party faded. With `mark`, a yellow line
 * shows how many yeas the vote needed to pass. Hovering (or a screen reader) gives the counts in
 * words; TallyKey explains the colours once per list.
 */
export function TallyBar({ groups, mark }: { groups: PartyTally[]; mark?: PassMark | null }) {
  const label = `${tallyWords(groups)}${mark ? ` ${mark.label}` : ""}`;
  return (
    <div className="tally-wrap" role="img" aria-label={label} title={label}>
      <div className="tally">
        {groups.map((g) => (
          <i key={`y${g.caucus}`} style={{ flex: g.yea, background: groupColor(g.caucus) }} />
        ))}
        {groups.map((g) => (
          <i key={`n${g.caucus}`} style={{ flex: g.nay, background: nayColor(g.caucus) }} />
        ))}
      </div>
      {mark ? <b className="pass" style={{ left: `min(calc(${(mark.at * 100).toFixed(2)}% - 1px), calc(100% - 2px))` }} /> : null}
    </div>
  );
}

function nayColor(caucus: string): string {
  return `color-mix(in srgb, ${groupColor(caucus)} 35%, var(--bg))`;
}

/**
 * One-line key for the vote bars, shown once above a list of them: what each shade means and the
 * yellow pass line. `pass` false leaves the line out (lists whose bars don't draw one).
 */
export function TallyKey({ pass = true }: { pass?: boolean }) {
  const sw = (bg: string) => <i className="sw8" style={{ background: bg }} aria-hidden="true" />;
  return (
    <p className="legend tkey">
      <span className="sr">How to read the vote bars: </span>
      <span>
        {sw(groupColor("D"))}
        {sw(groupColor("R"))} Yeas (Democrats, Republicans)
      </span>
      <span>
        {sw(nayColor("D"))}
        {sw(nayColor("R"))} Nays, paler
      </span>
      {pass ? (
        <span>
          <i className="tkline" aria-hidden="true" /> Yeas needed to pass
        </span>
      ) : null}
    </p>
  );
}

import { countText, type CountGroup } from "@/lib/bill-view";
import { groupColor } from "@/lib/vote-math";

/**
 * A committee's members by the party they count with: a thin bar in the party colours and the
 * counts in words ("Republicans 26 · Democrats* 21"; * where independents who caucus with the
 * party are counted in). Members with no party on record are grey, like independents.
 */
export function PartySplit({ groups, bar = true }: { groups: CountGroup[]; bar?: boolean }) {
  if (groups.length === 0) return null;
  return (
    <>
      {bar ? (
        <div className="pbar" aria-hidden="true" style={{ maxWidth: 360, height: 6, marginTop: 6 }}>
          {groups.map((g) => (
            <i key={g.caucus} style={{ flex: g.n, background: groupColor(g.caucus) }} />
          ))}
        </div>
      ) : null}
      <div className="note" style={{ marginTop: 4 }}>
        {countText(groups)}
      </div>
    </>
  );
}

/**
 * Official identifiers (a member's Bioguide ID, committee codes), tucked into a closed line so
 * they're there for anyone matching records but out of everyone else's way.
 */
export function RecordIds({ items }: { items: { label: string; value: string }[] }) {
  if (items.length === 0) return null;
  return (
    <details className="recids">
      <summary>Record IDs</summary>
      <dl>
        {items.map((i) => (
          <div key={`${i.label}-${i.value}`}>
            <dt>{i.label}</dt>
            <dd>{i.value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

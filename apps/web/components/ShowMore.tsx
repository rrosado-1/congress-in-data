import type { ReactNode } from "react";

/** How many items a long list shows before "Show all". */
export const SHOWN_FIRST = 10;

/**
 * A list that shows its first `first` items and keeps the rest behind "Show all N", with no
 * script: the rest sit in a <details> under a second list with the same class. A list only a few
 * longer than `first` is shown whole, since hiding two items saves nothing.
 */
export function ShowMoreList({ items, first = SHOWN_FIRST, className }: { items: ReactNode[]; first?: number; className?: string }) {
  if (items.length <= first + 2) return <ul className={className}>{items}</ul>;
  return (
    <>
      <ul className={className}>{items.slice(0, first)}</ul>
      <details className="more">
        <summary>
          <span className="o">Show all {items.length.toLocaleString("en-US")}</span>
          <span className="c">Show fewer</span>
        </summary>
        <ul className={className}>{items.slice(first)}</ul>
      </details>
    </>
  );
}

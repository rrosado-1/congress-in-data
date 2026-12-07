"use client";

import { useEffect, useRef, type ReactNode } from "react";

/**
 * A list's filters folded behind one "Filters" row, for phones: the summary row says which
 * filters are on, and opening it shows the chip groups with their names. Wide screens show the
 * chips inline instead (.fwide); globals.css shows one or the other at the 600px breakpoint.
 *
 * It's a <details>, so it opens and closes with no script, from the keyboard, and reads to a
 * screen reader as a button with its expanded state. With script, picking a filter (which changes
 * `stateKey`) closes it again so the list shows, and if focus was inside it goes back to the
 * summary rather than being left on a chip that's now hidden.
 */
export function FilterDrawer({
  summary,
  active,
  stateKey,
  children,
}: {
  /** What's on, in a few words, e.g. "House · Close". */
  summary: string;
  /** True when any filter is away from its default; the summary is then shown in the accent color. */
  active: boolean;
  /** Changes whenever the filters do (the list's query string). */
  stateKey: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const prevKey = useRef(stateKey);
  useEffect(() => {
    if (prevKey.current === stateKey) return;
    prevKey.current = stateKey;
    const d = ref.current;
    if (!d || !d.open) return;
    const hadFocus = d.contains(document.activeElement);
    d.open = false;
    if (hadFocus) d.querySelector("summary")?.focus();
  }, [stateKey]);

  return (
    <details ref={ref} className="fdrawer" data-active={active || undefined}>
      <summary>
        <span className="ft">Filters</span>
        <span className="fs">
          <span className="sr">: </span>
          {summary}
        </span>
        <span className="fchev" aria-hidden="true" />
      </summary>
      <div className="fpanel">{children}</div>
    </details>
  );
}

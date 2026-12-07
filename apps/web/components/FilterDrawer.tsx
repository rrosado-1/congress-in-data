"use client";

import { Fragment, useEffect, useRef, type MouseEvent, type ReactNode } from "react";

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
  /** What's on, each in a few words, e.g. ["House", "Close"]; shown with dots between them. */
  summary: string[];
  /** True when any filter is away from its default; the summary is then shown in the accent color. */
  active: boolean;
  /** Changes whenever the filters do (the list's query string). */
  stateKey: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const prevKey = useRef(stateKey);
  const close = () => {
    const d = ref.current;
    if (!d || !d.open) return;
    const hadFocus = d.contains(document.activeElement);
    d.open = false;
    if (hadFocus) d.querySelector<HTMLElement>(":scope > summary")?.focus();
  };
  useEffect(() => {
    if (prevKey.current === stateKey) return;
    prevKey.current = stateKey;
    close();
  }, [stateKey]);
  // Tapping the chip that's already on goes nowhere new, so stateKey won't change: close here instead.
  const onPanelClick = (e: MouseEvent<HTMLDivElement>) => {
    const link = (e.target as Element).closest("a");
    if (link?.getAttribute("aria-current") === "true") close();
  };

  return (
    <details ref={ref} className="fdrawer" data-active={active || undefined}>
      <summary>
        <span className="ft">Filters</span>
        <span className="fs">
          <span className="sr">: </span>
          {summary.map((part, i) => (
            <Fragment key={part}>
              {i > 0 ? (
                <>
                  <span aria-hidden="true"> · </span>
                  <span className="sr">, </span>
                </>
              ) : null}
              {part}
            </Fragment>
          ))}
        </span>
        <span className="fchev" aria-hidden="true" />
      </summary>
      <div className="fpanel" onClick={onPanelClick}>
        {children}
      </div>
    </details>
  );
}

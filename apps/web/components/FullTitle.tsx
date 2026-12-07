"use client";

import { useCallback, useEffect, useId, useRef, useState, type PointerEvent, type ReactNode } from "react";
import type { FullText } from "@/lib/format";

/** Wait before a hover opens the full text, so moving the mouse across a list doesn't flash it. */
const HOVER_OPEN_MS = 250;
/** Wait before leaving closes it, so the mouse can move from the title into the box (to select or scroll). */
const HOVER_CLOSE_MS = 150;
const GAP = 6;
const EDGE = 8;

/**
 * A short title with its full text behind it: `children` (the short title, a link or plain text),
 * then a small "…" button. The full text opens over the page:
 *  - on hover, with a mouse;
 *  - on the button, by tap, click, or Enter/Space from the keyboard, and stays open until it's
 *    pressed again, Escape is pressed, or the reader presses elsewhere.
 * The box is a popover in the page's top layer, so no list, table or scroll area clips it, and it is
 * placed by the title with fixed coordinates. Without the full text, only `children` are shown.
 *
 * In a row that is a link as a whole, raise this above the row's link (the feed's rows do): a button
 * can't sit inside a link.
 */
export function FullTitle({ full, children, className }: { full: FullText | null | undefined; children: ReactNode; className?: string }) {
  const id = useId();
  const wrap = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // "hover" opened by the mouse and closes when it leaves; "pinned" opened by the button.
  const [open, setOpen] = useState<null | "hover" | "pinned">(null);

  const place = useCallback(() => {
    const w = wrap.current;
    const p = pop.current;
    if (!w || !p) return;
    const r = w.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const width = Math.min(480, vw - EDGE * 2);
    p.style.width = `${width}px`;
    const left = Math.min(Math.max(r.left, EDGE), vw - width - EDGE);
    const h = p.offsetHeight;
    let top = r.bottom + GAP;
    // Above the title when there's no room below and there is room above.
    if (top + h > vh - EDGE && r.top - GAP - h >= EDGE) top = r.top - GAP - h;
    p.style.left = `${left}px`;
    p.style.top = `${Math.max(EDGE, top)}px`;
  }, []);

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  // Show or hide the popover to match `open`.
  useEffect(() => {
    const p = pop.current;
    if (!p || typeof p.showPopover !== "function") return;
    const shown = p.matches(":popover-open");
    if (open && !shown) {
      p.showPopover();
      place();
    } else if (!open && shown) {
      p.hidePopover();
    }
  }, [open, place]);

  // While open, follow the title as the page scrolls or resizes, and close on Escape or a press
  // anywhere outside the title and the box. (A "manual" popover, so the browser's own closing
  // doesn't race the button: with "auto", pressing the button to close would close and reopen it.)
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      const t = e.target as Node | null;
      if (t && (wrap.current?.contains(t) || pop.current?.contains(t))) return;
      setOpen(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(null);
      // Back to the button when the box was opened from it, so keyboard users aren't lost.
      if (pop.current?.contains(document.activeElement) || wrap.current?.contains(document.activeElement)) {
        wrap.current?.querySelector<HTMLButtonElement>(".ftb")?.focus();
      }
    };
    window.addEventListener("scroll", place, { passive: true, capture: true });
    window.addEventListener("resize", place);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("scroll", place, { capture: true });
      window.removeEventListener("resize", place);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open, place]);

  useEffect(() => clear, []);

  if (!full) return <>{children}</>;

  const enter = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    clear();
    if (open) return;
    timer.current = setTimeout(() => setOpen((o) => o ?? "hover"), HOVER_OPEN_MS);
  };
  const leave = (e?: PointerEvent) => {
    if (e && e.pointerType !== "mouse") return;
    clear();
    timer.current = setTimeout(() => setOpen((o) => (o === "hover" ? null : o)), HOVER_CLOSE_MS);
  };

  return (
    <span ref={wrap} className={className ? `ftw ${className}` : "ftw"} onPointerEnter={enter} onPointerLeave={leave} onClick={(e) => {
        // A press on the short title's own text (not a link in it) opens the full text too: in a row that's a link as a
        // whole, that text sits above the row's link, and a press there should still do something.
        const t = e.target as Element;
        if (t.closest("a, button, .ftp")) return;
        clear();
        setOpen((o) => (o === "pinned" ? null : "pinned"));
      }}>
      {children}
      <button
        type="button"
        className="ftb"
        aria-label={open === "pinned" ? "Hide the full title" : "Show the full title"}
        aria-expanded={open !== null}
        aria-controls={id}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          clear();
          setOpen((o) => (o === "pinned" ? null : "pinned"));
        }}
      >
        <span aria-hidden="true">…</span>
      </button>
      <span
        ref={pop}
        id={id}
        className="ftp"
        role="note"
        popover="manual"
        onPointerEnter={(e) => {
          if (e.pointerType === "mouse") clear();
        }}
        onPointerLeave={(e) => {
          if (open === "hover") leave(e);
        }}
      >
        {full.label ? <b>{full.label}: </b> : null}
        {full.text}
      </span>
    </span>
  );
}

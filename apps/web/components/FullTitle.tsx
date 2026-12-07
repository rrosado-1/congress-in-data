"use client";

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import type { FullText } from "@/lib/format";

/** Wait before a hover opens the full text, so moving the mouse across a list doesn't flash it. */
const HOVER_OPEN_MS = 250;
/** Wait before leaving closes it, so the mouse can move from the title into the box (to select or scroll). */
const HOVER_CLOSE_MS = 150;
const GAP = 6;
const EDGE = 8;

type OpenState = null | "hover" | "pinned";

interface Shared {
  /** True when the scope's FullTitle has a full text to show (FullTitleScope only). */
  enabled: boolean;
  open: OpenState;
  setOpen: (f: (o: OpenState) => OpenState) => void;
  clear: () => void;
  enter: (e: PointerEvent) => void;
  leave: (e?: PointerEvent) => void;
}

/** Open state with hover timing: "hover" opened by the mouse and closes when it leaves; "pinned" opened by a press. */
function useShared(enabled: boolean): Shared {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, set] = useState<OpenState>(null);
  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clear, [clear]);
  return useMemo(
    () => ({
      enabled,
      open,
      setOpen: (f: (o: OpenState) => OpenState) => set(f),
      clear,
      enter: (e: PointerEvent) => {
        if (e.pointerType !== "mouse") return;
        clear();
        timer.current = setTimeout(() => set((o) => o ?? "hover"), HOVER_OPEN_MS);
      },
      leave: (e?: PointerEvent) => {
        if (e && e.pointerType !== "mouse") return;
        clear();
        timer.current = setTimeout(() => set((o) => (o === "hover" ? null : o)), HOVER_CLOSE_MS);
      },
    }),
    [enabled, open, clear],
  );
}

const Scope = createContext<Shared | null>(null);

/**
 * Shares one FullTitle's open state with FullTitleHover areas elsewhere in `children`, so hovering
 * another part of a row (the feed's headline) opens the same box. `enabled` is whether that
 * FullTitle has a full text.
 */
export function FullTitleScope({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const shared = useShared(enabled);
  return <Scope.Provider value={shared}>{children}</Scope.Provider>;
}

/** Text that opens its scope's full title on hover, like the short title itself. Nothing else changes. */
export function FullTitleHover({ children }: { children: ReactNode }) {
  const s = useContext(Scope);
  if (!s?.enabled) return <>{children}</>;
  return (
    <span className="fth" onPointerEnter={s.enter} onPointerLeave={s.leave}>
      {children}
    </span>
  );
}

/**
 * A short title with its full text behind it: `children` (the short title, a link or plain text),
 * then a small "…" button. The full text opens over the page:
 *  - on hover, with a mouse;
 *  - on the button, by tap, click, or Enter/Space from the keyboard, and stays open until it's
 *    pressed again, Escape is pressed, the reader presses elsewhere, or the title scrolls away.
 * The box is a popover in the page's top layer, so no list, table or scroll area clips it, and it is
 * placed by the title with fixed coordinates. Without the full text, only `children` are shown.
 *
 * In a row that is a link as a whole, raise this above the row's link (the feed's rows do): a button
 * can't sit inside a link.
 */
export function FullTitle({
  full,
  children,
  className,
  pressText = false,
}: {
  full: FullText | null | undefined;
  children: ReactNode;
  className?: string;
  /** A press on the short title's own text opens the box too: for text that sits above a row's link (the feed's). */
  pressText?: boolean;
}) {
  const id = useId();
  const wrap = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLSpanElement>(null);
  const own = useShared(!!full);
  const scoped = useContext(Scope);
  const { open, setOpen, clear, enter, leave } = scoped ?? own;

  const place = useCallback(() => {
    const w = wrap.current;
    const p = pop.current;
    if (!w || !p) return;
    const r = w.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    // The title has scrolled out of view: close rather than leave the box stuck at an edge.
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) {
      setOpen(() => null);
      return;
    }
    const width = Math.min(480, vw - EDGE * 2);
    p.style.width = `${width}px`;
    const left = Math.min(Math.max(r.left, EDGE), vw - width - EDGE);
    const h = p.offsetHeight;
    let top = r.bottom + GAP;
    // Above the title when there's no room below and there is room above.
    if (top + h > vh - EDGE && r.top - GAP - h >= EDGE) top = r.top - GAP - h;
    p.style.left = `${left}px`;
    p.style.top = `${Math.max(EDGE, top)}px`;
  }, [setOpen]);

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
      setOpen(() => null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(() => null);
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
  }, [open, place, setOpen]);

  if (!full) return <>{children}</>;

  const pin = () => {
    if (typeof HTMLElement.prototype.showPopover !== "function") return;
    clear();
    setOpen((o) => (o === "pinned" ? null : "pinned"));
  };

  return (
    <span
      ref={wrap}
      className={className ? `ftw ${className}` : "ftw"}
      onPointerEnter={enter}
      onPointerLeave={leave}
      onClick={
        pressText
          ? (e) => {
              // In a row that's a link as a whole, this text sits above the row's link, so a press there should still do
              // something. Not a double click or the end of a text selection.
              if ((e.target as Element).closest("a, button, .ftp") || e.detail > 1 || !window.getSelection()?.isCollapsed) return;
              pin();
            }
          : undefined
      }
    >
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
          pin();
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

"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { REPORT_TURNSTILE_ACTION } from "@/lib/report-action";

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, options: Record<string, unknown>) => string;
      reset: (id?: string) => void;
      remove: (id: string) => void;
    };
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
// Inlined at build time. Without it the form explains that reports aren't open yet.
const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;

function loadScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  const existing = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT_SRC}"]`);
  return new Promise((resolve, reject) => {
    const script = existing ?? Object.assign(document.createElement("script"), { src: SCRIPT_SRC, async: true });
    script.addEventListener("load", () => resolve());
    script.addEventListener("error", () => reject(new Error("turnstile script failed")));
    if (!existing) document.head.appendChild(script);
  });
}

/** Footer "Report a problem with this page" form, as in the mockup, with a Turnstile check. */
export function ReportForm() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [contact, setContact] = useState("");
  const [token, setToken] = useState("");
  const [state, setState] = useState<{ kind: "idle" | "sending" | "done" | "error"; text?: string }>({ kind: "idle" });
  const widget = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !SITE_KEY || !widget.current || widgetId.current) return;
    let cancelled = false;
    loadScript()
      .then(() => {
        if (cancelled || !widget.current || !window.turnstile) return;
        widgetId.current = window.turnstile.render(widget.current, {
          sitekey: SITE_KEY,
          action: REPORT_TURNSTILE_ACTION,
          callback: (t: string) => setToken(t),
          "expired-callback": () => setToken(""),
          "error-callback": () => setToken(""),
        });
      })
      .catch(() => setState({ kind: "error", text: "The bot check didn't load. Check your connection or ad blocker and reload." }));
    return () => {
      cancelled = true;
    };
  }, [open]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!message.trim()) return setState({ kind: "error", text: "Say what looks wrong." });
    if (!token) return setState({ kind: "error", text: "Wait for the bot check to finish, then send." });
    setState({ kind: "sending" });
    try {
      const response = await fetch("/api/report", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ page_path: pathname, message, contact, token }),
      });
      const result = (await response.json().catch(() => ({}))) as { message?: string };
      if (response.ok) {
        setMessage("");
        setContact("");
        setState({ kind: "done", text: result.message ?? "Thanks. Your report is in." });
      } else {
        setState({ kind: "error", text: result.message ?? "Your report couldn't be sent. Try again later." });
      }
    } catch {
      setState({ kind: "error", text: "Your report couldn't be sent. Check your connection and try again." });
    } finally {
      // A Turnstile token works once, so get a fresh one for the next report.
      setToken("");
      if (widgetId.current) window.turnstile?.reset(widgetId.current);
    }
  }

  return (
    <details className="report" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>Report a problem with this page</summary>
      {!SITE_KEY ? (
        <p className="note">Reports aren&apos;t switched on yet.</p>
      ) : (
        <form onSubmit={submit}>
          <label htmlFor="report-text" className="note">
            What looks wrong? Include the vote or member if you can.
          </label>
          <textarea id="report-text" maxLength={4000} value={message} onChange={(e) => setMessage(e.target.value)} required />
          <label htmlFor="report-contact" className="note">
            Email, if you&apos;d like a reply (optional)
          </label>
          <input id="report-contact" className="field" type="email" maxLength={200} value={contact} onChange={(e) => setContact(e.target.value)} />
          <div ref={widget} style={{ marginTop: 10 }} />
          <button className="btn" type="submit" disabled={state.kind === "sending"}>
            {state.kind === "sending" ? "Sending…" : "Send report"}
          </button>
          {state.text ? (
            <p className="note" role="status">
              {state.text}
            </p>
          ) : null}
        </form>
      )}
    </details>
  );
}

"use client";

import { useEffect, useState } from "react";
import { applyTheme, parseTheme, THEME_KEY, type ThemeChoice } from "@/lib/theme";

const CHOICES: { value: ThemeChoice; label: string; icon: React.ReactNode }[] = [
  {
    value: "light",
    label: "Light",
    icon: (
      <>
        <circle cx="10" cy="10" r="3.4" />
        <path d="M10 2.2v2M10 15.8v2M2.2 10h2M15.8 10h2M4.5 4.5l1.4 1.4M14.1 14.1l1.4 1.4M4.5 15.5l1.4-1.4M14.1 5.9l1.4-1.4" />
      </>
    ),
  },
  { value: "dark", label: "Dark", icon: <path d="M15.6 12.4A6.4 6.4 0 0 1 7.6 4.4a6.4 6.4 0 1 0 8 8z" /> },
  {
    value: "system",
    label: "Match device",
    icon: (
      <>
        <rect x="2.6" y="3.6" width="14.8" height="10" rx="1.6" />
        <path d="M7 17.2h6M10 13.6v3.6" />
      </>
    ),
  },
];

/**
 * Light / dark / match-device switch in the header. The highlight comes from CSS on <html
 * data-theme>, which the boot script in <head> sets before paint, so the right button is lit from
 * the first frame; aria-pressed catches up once this has mounted.
 */
export function ThemeToggle() {
  const [choice, setChoice] = useState<ThemeChoice | null>(null);

  useEffect(() => {
    const read = () => setChoice(parseTheme(document.documentElement.getAttribute("data-theme")));
    read();
    // Another tab changed it: follow along.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== THEME_KEY && e.key !== null) return;
      applyTheme(parseTheme(e.newValue));
      read();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const pick = (value: ThemeChoice) => {
    applyTheme(value);
    setChoice(value);
  };

  return (
    <div className="theme" role="group" aria-label="Color theme">
      {CHOICES.map((c) => (
        <button
          key={c.value}
          type="button"
          data-v={c.value}
          aria-pressed={choice === null ? undefined : choice === c.value}
          aria-label={c.label}
          title={c.label === "Match device" ? "Match your device's setting" : `${c.label} theme`}
          onClick={() => pick(c.value)}
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            {c.icon}
          </svg>
        </button>
      ))}
    </div>
  );
}

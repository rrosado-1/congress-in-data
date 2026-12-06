/**
 * Light or dark theme. With no saved choice the site follows the device's setting (the CSS uses
 * light-dark() under `color-scheme: light dark`); a saved choice sets data-theme on <html>, which
 * pins color-scheme to that one theme. The choice is kept in localStorage, on this device only.
 */
export type ThemeChoice = "system" | "light" | "dark";

export const THEME_KEY = "cid-theme";

export function parseTheme(value: unknown): ThemeChoice {
  return value === "light" || value === "dark" ? value : "system";
}

/**
 * Runs in <head> before the page is painted, so a saved theme shows from the first frame with no
 * flash of the other one. Kept tiny and self-contained; it must not throw (private browsing can
 * block localStorage).
 */
export const THEME_BOOT_SCRIPT = `(function(){try{var t=localStorage.getItem(${JSON.stringify(THEME_KEY)});if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}})();`;

/** Show a choice on the page and keep it for later visits. */
export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
  try {
    if (choice === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Storage blocked: the choice still applies to this page.
  }
}

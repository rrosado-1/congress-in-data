import { describe, expect, it } from "vitest";
import { parseTheme, THEME_BOOT_SCRIPT, THEME_KEY } from "../lib/theme";

describe("theme choice", () => {
  it("keeps light and dark, and reads anything else as following the device", () => {
    expect(parseTheme("light")).toBe("light");
    expect(parseTheme("dark")).toBe("dark");
    expect(parseTheme(null)).toBe("system");
    expect(parseTheme("blue")).toBe("system");
  });

  it("boot script sets a saved theme on <html> and survives blocked storage", () => {
    const attrs: Record<string, string> = {};
    const run = (storage: { getItem: (k: string) => string | null }) =>
      new Function("localStorage", "document", THEME_BOOT_SCRIPT)(storage, {
        documentElement: { setAttribute: (k: string, v: string) => (attrs[k] = v) },
      });
    run({ getItem: (k) => (k === THEME_KEY ? "dark" : null) });
    expect(attrs["data-theme"]).toBe("dark");
    delete attrs["data-theme"];
    run({ getItem: () => "purple" });
    expect(attrs["data-theme"]).toBeUndefined();
    expect(() =>
      run({
        getItem: () => {
          throw new Error("blocked");
        },
      }),
    ).not.toThrow();
  });
});

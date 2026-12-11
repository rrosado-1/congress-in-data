import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ISSUES_URL, reportsOpen } from "../lib/report";

// The status panel reads the database; it's PR 15's and unchanged here.
vi.mock("@/components/DataStatus", () => ({ DataStatus: () => null }));

const { default: DataPage } = await import("../app/data/page");

const OPEN = {
  NEXT_PUBLIC_TURNSTILE_SITE_KEY: "site",
  TURNSTILE_SECRET_KEY: "secret",
  NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SECRET_KEY: "sb_secret_x",
};

function render(): string {
  return renderToStaticMarkup(DataPage());
}

afterEach(() => vi.unstubAllEnvs());

describe("reportsOpen", () => {
  it("needs all four settings", () => {
    expect(reportsOpen(OPEN)).toBe(true);
    for (const key of Object.keys(OPEN)) {
      expect(reportsOpen({ ...OPEN, [key]: undefined })).toBe(false);
      expect(reportsOpen({ ...OPEN, [key]: "  " })).toBe(false);
    }
    expect(reportsOpen({})).toBe(false);
  });
});

describe("/data", () => {
  it("has the sections the footer and other pages link to", () => {
    const html = render();
    for (const id of ["sources", "credits", "freshness", "corrections", "privacy"]) expect(html).toContain(`id="${id}"`);
  });

  it("no longer says bills and committees are coming", () => {
    const html = render();
    expect(html).not.toMatch(/later update/i);
    expect(html).not.toMatch(/once automatic syncing is on/i);
    expect(html).toContain("Bills, laws and committee names");
  });

  it("points to the issue tracker and doesn't promise the form while it's off", () => {
    for (const key of Object.keys(OPEN)) vi.stubEnv(key, "");
    const html = render();
    expect(html).toContain(`href="${ISSUES_URL}"`);
    expect(html).toContain("isn&#x27;t open yet");
    expect(html).not.toContain("Use <b>Report a problem with this page</b>");
    expect(html).toContain("Once the report form opens");
  });

  it("points to the form once it's on", () => {
    for (const [key, value] of Object.entries(OPEN)) vi.stubEnv(key, value);
    const html = render();
    expect(html).toContain("Use <b>Report a problem with this page</b>");
    expect(html).not.toContain("isn&#x27;t open yet");
    expect(html).toContain(`href="${ISSUES_URL}"`);
  });

  it("states licences only where the source states one", () => {
    const html = render();
    expect(html.match(/CC0 1\.0/g)?.length).toBe(2);
    expect(html).toContain("No licence is stated for this data");
    expect(html).toContain("We found no stated terms of use for these records.");
    expect(html).toContain("We found no stated terms for reusing these records on senate.gov.");
  });

  it("names no hosting service, job or file format, only public sources", () => {
    for (const reportsOn of [false, true]) {
      for (const [key, value] of Object.entries(OPEN)) vi.stubEnv(key, reportsOn ? value : "");
      const html = render();
      expect(html).not.toMatch(/supabase|vercel|\bsync|backfill|incremental|nightly|database|\bAPI\b|\bXML\b|JSON|README|\bhash\b/i);
    }
  });

  it("uses a plain https link to the public tracker", () => {
    expect(ISSUES_URL).toMatch(/^https:\/\/github\.com\/[^/]+\/congress-in-data\/issues$/);
  });
});

describe("the update status panel", () => {
  it("labels updates and results in plain words", async () => {
    const { JOB_TEXT, runText } = await vi.importActual<typeof import("../components/DataStatus")>("../components/DataStatus");
    const words = JSON.stringify(Object.values(JOB_TEXT));
    expect(words).not.toMatch(/sync|backfill|incremental|nightly|cron|job/i);
    expect(runText(null)).toBe("None yet");
    expect(runText({ status: "running", started_at: "2026-12-02T11:00:00Z", finished_at: null } as never)).toMatch(/^In progress since /);
    expect(runText({ status: "partial", started_at: "2026-12-02T11:00:00Z", finished_at: "2026-12-02T11:13:00Z" } as never)).toMatch(/^Partly finished, /);
  });
});

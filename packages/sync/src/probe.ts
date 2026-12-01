// TEMPORARY: dumps sample source payloads to the log so parsers can be written against real files.
import { userAgent } from "./http.js";
import type { JobContext } from "./jobs/context.js";

export async function probe(ctx: JobContext): Promise<void> {
  const headers = { "user-agent": userAgent(ctx.env.contactUrl) };
  const urls = [
    "https://www.senate.gov/legislative/LIS/roll_call_votes/vote1191/vote_119_1_00015.xml",
    "https://www.senate.gov/legislative/LIS/roll_call_votes/vote1191/vote_119_1_00655.xml",
    "https://www.senate.gov/legislative/LIS/roll_call_votes/vote1191/vote_119_1_00659.xml",
    "https://www.senate.gov/legislative/LIS/roll_call_votes/vote1191/vote_119_1_00372.xml",
    "https://www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00114.xml",
    "https://www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00999.xml",
    "https://clerk.house.gov/evs/2026/roll100.xml",
    "https://clerk.house.gov/evs/2025/roll362.xml",
    "https://clerk.house.gov/evs/2025/roll363.xml",
  ];
  for (const url of urls) {
    await ctx.xmlThrottle.wait();
    try {
      const r = await fetch(url, { headers });
      const body = await r.text();
      console.log("PROBE " + JSON.stringify({ url, status: r.status, ct: r.headers.get("content-type"), lm: r.headers.get("last-modified"), body }));
    } catch (e) {
      console.log("PROBE " + JSON.stringify({ url, error: String(e) }));
    }
  }
  const api = [
    "/house-vote/119/2?limit=1",
    "/house-vote/119/1/1",
    "/house-vote/119/1/1/members",
  ];
  for (const path of api) {
    const url = new URL("https://api.congress.gov/v3" + path);
    url.searchParams.set("format", "json");
    ctx.budget.take();
    const r = await fetch(url, { headers: { "X-Api-Key": ctx.env.congressGovApiKey, accept: "application/json" } });
    const body = await r.text();
    console.log("PROBE " + JSON.stringify({ url: path, status: r.status, body }));
  }
}

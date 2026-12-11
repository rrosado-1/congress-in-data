import {
  clientHash,
  clientIp,
  expectedHostnames,
  insertReport,
  isTurnstileTestSecret,
  parseReport,
  turnstileAccepted,
  verifyTurnstile,
} from "@/lib/report";
import { REPORT_TURNSTILE_ACTION } from "@/lib/report-action";

/**
 * POST /api/report: the "Report a problem" form.
 * Body: { page_path, entity_ref?, message, contact?, token } where token is the Turnstile response.
 *
 * Needs, in Vercel (server-only, never NEXT_PUBLIC_):
 *   TURNSTILE_SECRET_KEY  the Turnstile widget's secret key
 *   SUPABASE_SECRET_KEY   a Supabase secret key (sb_secret_...)
 * and NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_TURNSTILE_SITE_KEY for the form itself.
 * Optional: TURNSTILE_EXPECTED_HOSTNAME, comma-separated hostnames the token must come from
 * (default: the host the report was posted to).
 */
const MAX_BODY_BYTES = 16_384;

function reply(status: number, message: string) {
  return Response.json({ ok: status === 200, message }, { status, headers: { "cache-control": "no-store" } });
}

export async function POST(request: Request) {
  // Trimmed, and a blank value counts as unset, as in reportsOpen() (lib/report.ts), so /data and this route agree.
  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY?.trim();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseSecret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!turnstileSecret || !supabaseUrl || !supabaseSecret) {
    return reply(503, "Reports aren't switched on yet.");
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return reply(413, "That report is too long.");
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400, "That report couldn't be read. Reload the page and try again.");
  }
  const parsed = parseReport(body);
  if (!parsed.ok) return reply(400, parsed.error);

  const ip = clientIp(request.headers);
  let check;
  try {
    check = await verifyTurnstile(parsed.value.token, turnstileSecret, ip);
  } catch {
    return reply(502, "The bot check couldn't be reached. Try again in a minute.");
  }
  const expected = {
    action: REPORT_TURNSTILE_ACTION,
    hostnames: expectedHostnames(request.url, process.env.TURNSTILE_EXPECTED_HOSTNAME),
    testSecret: isTurnstileTestSecret(turnstileSecret),
  };
  if (!turnstileAccepted(check, expected)) return reply(403, "The bot check didn't pass. Reload the page and try again.");

  const { token: _token, ...fields } = parsed.value;
  let outcome;
  try {
    outcome = await insertReport(supabaseUrl, supabaseSecret, { ...fields, client_hash: ip ? clientHash(ip, turnstileSecret) : null });
  } catch {
    outcome = "error" as const;
  }
  switch (outcome) {
    case "stored":
      return reply(200, "Thanks. Your report is in the corrections queue.");
    case "visitor_limit":
      return reply(429, "You've sent several reports in the last hour. Try again later.");
    case "busy":
      return reply(429, "We're getting a lot of reports right now. Try again in an hour.");
    case "full":
      return reply(503, "The corrections queue is full right now. Try again tomorrow.");
    default:
      return reply(500, "Your report couldn't be saved. Try again later.");
  }
}

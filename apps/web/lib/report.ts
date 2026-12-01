/**
 * Server side of the "Report a problem" form. Three layers stand between a visitor and the
 * data_reports table:
 *   1. Cloudflare Turnstile: the form's token is verified with Cloudflare before anything is stored.
 *   2. The database trigger data_reports_guard: at most 5 reports per visitor per hour (by a keyed
 *      hash of their IP, never the IP itself), 200 per hour overall, 1,000 unread in total.
 *   3. Visitors can't write to the table at all; only this server route can, with a secret key.
 */
import { createHmac, randomUUID } from "node:crypto";

export interface ReportInput {
  page_path: string;
  entity_ref: string | null;
  message: string;
  contact: string | null;
  token: string;
}

export type ParseResult = { ok: true; value: ReportInput } | { ok: false; error: string };

/** Same limits as the table's check constraints, so a bad request fails here, not in the database. */
export function parseReport(body: unknown): ParseResult {
  if (!body || typeof body !== "object") return { ok: false, error: "Send the report as JSON." };
  const b = body as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const message = str(b.message);
  const page = str(b.page_path);
  const entity = str(b.entity_ref);
  const contact = str(b.contact);
  const token = str(b.token);
  if (!message) return { ok: false, error: "Say what looks wrong." };
  if (message.length > 4000) return { ok: false, error: "Keep the report under 4,000 characters." };
  if (!page.startsWith("/") || page.length > 300) return { ok: false, error: "Missing the page the report is about." };
  if (entity.length > 100) return { ok: false, error: "That reference is too long." };
  if (contact.length > 200) return { ok: false, error: "Keep the contact under 200 characters." };
  if (!token || token.length > 2048) return { ok: false, error: "The bot check didn't finish. Try again." };
  return { ok: true, value: { page_path: page, entity_ref: entity || null, message, contact: contact || null, token } };
}

/** Client IP as Vercel reports it (Vercel sets x-forwarded-for itself; see the PR notes). */
export function clientIp(headers: Headers): string | null {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip")?.trim() || null;
}

/** Keyed hash of the IP for rate limiting. 64 hex characters; the IP isn't stored. */
export function clientHash(ip: string, key: string): string {
  return createHmac("sha256", key).update(`report-ip:${ip}`).digest("hex");
}

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export interface TurnstileResult {
  success: boolean;
  "error-codes"?: string[];
  action?: string;
  hostname?: string;
}

export async function verifyTurnstile(token: string, secret: string, ip: string | null, fetchImpl: typeof fetch = fetch): Promise<TurnstileResult> {
  const response = await fetchImpl(SITEVERIFY_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret, response: token, ...(ip ? { remoteip: ip } : {}), idempotency_key: randomUUID() }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return { success: false, "error-codes": [`http-${response.status}`] };
  return (await response.json()) as TurnstileResult;
}

/** Turnstile passed, and if it says which widget it came from, it's ours. Cloudflare's test keys report no action. */
export function turnstileAccepted(result: TurnstileResult): boolean {
  return result.success === true && (result.action === undefined || result.action === "" || result.action === "report");
}

export type InsertOutcome = "stored" | "visitor_limit" | "busy" | "full" | "error";

/**
 * Inserts through Supabase's REST API with a secret key (sb_secret_...). New secret keys go in
 * the apikey header only; a legacy service_role JWT also needs the Authorization header.
 */
export async function insertReport(
  supabaseUrl: string,
  secretKey: string,
  row: Omit<ReportInput, "token"> & { client_hash: string | null },
  fetchImpl: typeof fetch = fetch,
): Promise<InsertOutcome> {
  const headers: Record<string, string> = {
    apikey: secretKey,
    "content-type": "application/json",
    prefer: "return=minimal",
  };
  if (secretKey.startsWith("eyJ")) headers.authorization = `Bearer ${secretKey}`;
  const response = await fetchImpl(`${supabaseUrl.replace(/\/$/, "")}/rest/v1/data_reports`, {
    method: "POST",
    headers,
    body: JSON.stringify(row),
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (response.ok) return "stored";
  const error = (await response.json().catch(() => null)) as { hint?: string } | null;
  if (error?.hint === "visitor_limit") return "visitor_limit";
  if (error?.hint === "hourly_limit") return "busy";
  if (error?.hint === "unread_limit") return "full";
  return "error";
}

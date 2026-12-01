import { revalidateTag } from "next/cache";
import { timingSafeEqual } from "node:crypto";

/**
 * Called by the sync job after a successful run.
 * POST { "tags": ["votes", "vote:s-119-1-123", "member:A000370"] }
 * Authorization: Bearer <REVALIDATE_SECRET>
 */
export async function POST(request: Request) {
  const secret = process.env.REVALIDATE_SECRET;
  if (!secret) {
    return Response.json({ error: "revalidation is not configured" }, { status: 503 });
  }
  if (!isAuthorized(request.headers.get("authorization"), secret)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "body must be JSON" }, { status: 400 });
  }

  const tags = (body as { tags?: unknown })?.tags;
  if (!Array.isArray(tags) || tags.length === 0 || tags.length > 500 || !tags.every(isTag)) {
    return Response.json({ error: "tags must be a non-empty array of short strings" }, { status: 400 });
  }

  for (const tag of tags) revalidateTag(tag, "max");
  return Response.json({ revalidated: tags.length });
}

function isTag(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function isAuthorized(header: string | null, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(header ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

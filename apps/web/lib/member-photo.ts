/**
 * Member photos: Congress.gov's photo of each member, which the nightly sync stores as
 * members.depiction_url with its credit line, members.depiction_credit (packages/sync/src/member-photos.ts).
 * The site shows the photo from Congress.gov's own address; nothing is copied.
 */

/** Only a Congress.gov member photo link is shown; anything else falls back to initials. */
const PHOTO_URL = /^https:\/\/(www\.)?congress\.gov\/img\/member\/[A-Za-z0-9._-]+\.(jpe?g|png|gif|webp)$/i;

export function memberPhotoUrl(raw: string | null | undefined): string | null {
  return typeof raw === "string" && PHOTO_URL.test(raw) ? raw : null;
}

/** Up to two letters for the placeholder shown without a photo (or while one loads or if it fails). */
export function memberInitials(first: string | null | undefined, last: string | null | undefined): string {
  const letter = (s: string | null | undefined) => (s ?? "").trim().match(/\p{L}/u)?.[0]?.toUpperCase() ?? "";
  return `${letter(first)}${letter(last)}` || "?";
}

/** The credit line under a member's photo: Congress.gov's own credit when it gives one. */
export function photoCreditLine(credit: string | null | undefined): string {
  const text = (credit ?? "").replace(/\s+/g, " ").trim();
  return text ? `Photo: ${text}, via Congress.gov` : "Photo: Congress.gov";
}

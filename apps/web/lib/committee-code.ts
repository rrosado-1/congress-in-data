/**
 * A committee address's code, checked. Kept apart from committee-view.ts, with no imports, so the
 * client-side 404 page (components/NotFoundPage.tsx) can use it without bundling the view helpers.
 */

/**
 * Congress.gov's systemCode: four letters and two digits (hsju00, hsag03). `canonical` is false when
 * it only differs in case (/committees/HSJU00), so the page can redirect to the one address that's
 * cached.
 */
export function parseCommitteeCode(raw: string): { code: string; canonical: boolean } | null {
  if (!/^[A-Za-z]{4}\d{2}$/.test(raw)) return null;
  const code = raw.toLowerCase();
  return { code, canonical: raw === code };
}

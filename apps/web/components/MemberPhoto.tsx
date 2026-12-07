import { memberInitials, memberPhotoUrl } from "@/lib/member-photo";

/**
 * A member's photo from Congress.gov, over a box with their initials. The image is decorative (the
 * name is always next to it), so its alt text is empty: if it fails to load, browsers draw nothing
 * and the initials show through, with no script needed. Without a photo link, only the initials.
 */
export function MemberPhoto({
  url,
  first,
  last,
  size,
  eager = false,
}: {
  url: string | null | undefined;
  first: string | null | undefined;
  last: string | null | undefined;
  size: "lg" | "sm";
  /** The member page's photo loads at once; the list's load as they scroll into view. */
  eager?: boolean;
}) {
  const src = memberPhotoUrl(url);
  return (
    <span className={`mphoto ${size}`} aria-hidden="true">
      <span>{memberInitials(first, last)}</span>
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element -- shown from Congress.gov as is: no image optimisation quota spent on it
        <img src={src} alt="" width={size === "lg" ? 96 : 36} height={size === "lg" ? 118 : 44} loading={eager ? "eager" : "lazy"} decoding="async" referrerPolicy="no-referrer" />
      ) : null}
    </span>
  );
}

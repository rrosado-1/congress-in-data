import { serializeJsonLd, type JsonLd as Data } from "@/lib/page-meta";

/** Structured data for search engines, as Next.js's JSON-LD guide recommends: a script tag in the page. */
export function JsonLd({ data }: { data: Data | Data[] }) {
  const items = Array.isArray(data) ? data : [data];
  return (
    <>
      {items.map((d, i) => (
        <script key={i} type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(d) }} />
      ))}
    </>
  );
}

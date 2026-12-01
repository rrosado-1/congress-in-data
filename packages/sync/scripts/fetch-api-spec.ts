/**
 * Downloads the latest Congress.gov OpenAPI spec into openapi/congress-gov.openapi.json.
 * Then run `npm run generate:api` to regenerate src/congress-gov/schema.ts.
 * The spec is committed so builds are reproducible; review the diff when you refresh it.
 */
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const SPEC_URL =
  "https://raw.githubusercontent.com/LibraryOfCongress/api.congress.gov/main/Documentation/openapi.json";

const response = await fetch(SPEC_URL);
if (!response.ok) throw new Error(`GET ${SPEC_URL} failed: ${response.status}`);
const spec = (await response.json()) as { openapi?: string };
if (!spec.openapi?.startsWith("3.")) throw new Error("expected an OpenAPI 3.x document");

const out = fileURLToPath(new URL("../openapi/congress-gov.openapi.json", import.meta.url));
await writeFile(out, JSON.stringify(spec, null, 2) + "\n");
console.log(`wrote ${out}`);

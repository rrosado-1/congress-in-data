/**
 * A real Postgres in the test process (PGlite, Postgres compiled to WebAssembly), with every
 * migration in supabase/migrations applied, for tests of SQL the site relies on. It sets up
 * Supabase's anon and authenticated roles with Supabase's default privileges first, as CI's
 * migrations job does, so grants and revokes mean the same here.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = fileURLToPath(new URL("../../../supabase/migrations/", import.meta.url));

export async function migratedDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    grant usage on schema public to anon, authenticated;
    alter default privileges in schema public grant all on tables to anon, authenticated;
    alter default privileges in schema public grant all on functions to anon, authenticated;
    alter default privileges in schema public grant all on sequences to anon, authenticated;
  `);
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    await db.exec(readFileSync(MIGRATIONS + file, "utf8"));
  }
  return db;
}

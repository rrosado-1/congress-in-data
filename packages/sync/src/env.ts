/**
 * Environment for the sync job. Secrets come from GitHub Actions secrets in CI,
 * or from a local .env file (see packages/sync/.env.example). Never log these values.
 */
export interface SyncEnv {
  congressGovApiKey: string;
  databaseUrl: string;
  revalidateUrl?: string;
  revalidateSecret?: string;
  contactUrl: string;
  /** Bills with stored actions but no stage the nightly gives a stage to, at most (SELF_HEAL_STAGE_LIMIT; 0 turns it off). */
  selfHealStageLimit?: number;
}

export class MissingEnvError extends Error {
  constructor(readonly missing: string[]) {
    super(`Missing required environment variables: ${missing.join(", ")}`);
    this.name = "MissingEnvError";
  }
}

/** The nightly's self-heal cap when SELF_HEAL_STAGE_LIMIT isn't set. */
export const DEFAULT_SELF_HEAL_STAGE_LIMIT = 5000;

/** SELF_HEAL_STAGE_LIMIT: a whole number, 0 to turn the self-heal off; anything else gives the default. */
export function selfHealStageLimit(raw: string | undefined): number {
  const text = (raw ?? "").trim();
  return /^[0-9]+$/.test(text) ? Number(text) : DEFAULT_SELF_HEAL_STAGE_LIMIT;
}

const DEFAULT_CONTACT_URL = "https://github.com/rrosado-1/congress-in-data";

export function readEnv(source: NodeJS.ProcessEnv = process.env): SyncEnv {
  const value = (name: string) => source[name]?.trim() || undefined;
  const missing = ["CONGRESS_GOV_API_KEY", "SUPABASE_DB_URL"].filter((name) => !value(name));
  if (missing.length > 0) throw new MissingEnvError(missing);

  return {
    congressGovApiKey: value("CONGRESS_GOV_API_KEY")!,
    databaseUrl: value("SUPABASE_DB_URL")!,
    revalidateUrl: value("REVALIDATE_URL"),
    revalidateSecret: value("REVALIDATE_SECRET"),
    contactUrl: value("SYNC_CONTACT_URL") ?? DEFAULT_CONTACT_URL,
    selfHealStageLimit: selfHealStageLimit(source.SELF_HEAL_STAGE_LIMIT),
  };
}

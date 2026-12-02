/**
 * Direct Postgres connection to Supabase for the sync job.
 * A direct connection (rather than the REST API) lets a vote and its member_votes
 * be replaced inside one transaction, so the site never shows half a vote.
 * Use the session pooler connection string: it works over IPv4 from GitHub-hosted runners.
 */
import postgres from "postgres";

export type Sql = postgres.Sql;
export type ReservedSql = postgres.ReservedSql;
/** A connection or an open transaction: anything that runs a query. */
export type Queryable = Sql | postgres.TransactionSql;

export function connect(databaseUrl: string): Sql {
  return postgres(databaseUrl, {
    max: 4,
    idle_timeout: 20,
    connect_timeout: 30,
    prepare: false, // safe with Supabase's poolers
    onnotice: () => {},
  });
}

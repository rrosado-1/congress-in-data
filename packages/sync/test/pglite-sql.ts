/**
 * Just enough of postgres.js's interface over PGlite for code that only writes tagged-template
 * queries with plain values (no sql(rows, ...columns) helpers) and sql.begin: each ${value} becomes
 * a $n parameter, and a query resolves to its rows. Lets the committee store run against a real,
 * migrated Postgres in unit tests.
 */
import type { PGlite, Transaction } from "@electric-sql/pglite";
import type { Sql } from "../src/db.js";

type Runner = Pick<PGlite, "query"> | Transaction;
type Tag = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>;

function tagged(db: Runner, log?: string[]): Tag {
  return async (strings, ...values) => {
    log?.push(strings.join("?"));
    let text = strings[0]!;
    values.forEach((_, i) => (text += `$${i + 1}${strings[i + 1]}`));
    const result = await db.query(text, values);
    return result.rows;
  };
}

/** A postgres.js-like Sql over PGlite; `log` collects each query's text, values as ?. */
export function pgliteSql(db: PGlite, log?: string[]): Sql {
  const sql = tagged(db, log) as Tag & { begin?: (fn: (tx: Tag) => Promise<unknown>) => Promise<unknown> };
  sql.begin = (fn) => db.transaction((tx) => fn(tagged(tx, log)));
  return sql as unknown as Sql;
}

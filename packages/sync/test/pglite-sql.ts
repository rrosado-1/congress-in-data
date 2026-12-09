/**
 * Just enough of postgres.js's interface over PGlite for code that writes tagged-template queries
 * with plain values, the sql(rows, ...columns) bulk-insert helper, and sql.begin: each ${value}
 * becomes a $n parameter, sql(rows, ...columns) becomes (columns) values ($n, ...), (...), and a
 * query resolves to its rows. Lets the committee store run against a real, migrated Postgres in
 * unit tests.
 */
import type { PGlite, Transaction } from "@electric-sql/pglite";
import type { Sql } from "../src/db.js";

type Runner = Pick<PGlite, "query"> | Transaction;
type Tag = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>;

/** What sql(rows, ...columns) returns: expanded where it's interpolated. */
class Rows {
  constructor(
    readonly rows: Record<string, unknown>[],
    readonly columns: string[],
  ) {}
}

function tagged(db: Runner, log?: string[]): Tag {
  // Not async: sql(rows, ...columns) must hand back its Rows at once, not a promise of them.
  const fn = ((first: unknown, ...values: unknown[]) => {
    if (!(Array.isArray(first) && "raw" in (first as object))) {
      const rows = (Array.isArray(first) ? first : [first]) as Record<string, unknown>[];
      return new Rows(rows, values.length > 0 ? (values as string[]) : Object.keys(rows[0] ?? {})) as unknown as unknown[];
    }
    return run(first as unknown as TemplateStringsArray, values);
  }) as unknown as Tag;
  const run = async (strings: TemplateStringsArray, values: unknown[]): Promise<unknown[]> => {
    log?.push(strings.join("?"));
    const params: unknown[] = [];
    let text = strings[0]!;
    values.forEach((value, i) => {
      if (value instanceof Rows) {
        const tuples = value.rows.map((row) => `(${value.columns.map((c) => (params.push(row[c] ?? null), `$${params.length}`)).join(", ")})`);
        text += `(${value.columns.join(", ")}) values ${tuples.join(", ")}`;
      } else {
        params.push(value);
        text += `$${params.length}`;
      }
      text += strings[i + 1];
    });
    const result = await db.query(text, params);
    return result.rows;
  };
  return fn;
}

/** A postgres.js-like Sql over PGlite; `log` collects each query's text, values as ?. */
export function pgliteSql(db: PGlite, log?: string[]): Sql {
  const sql = tagged(db, log) as Tag & { begin?: (fn: (tx: Tag) => Promise<unknown>) => Promise<unknown> };
  sql.begin = (fn) => db.transaction((tx) => fn(tagged(tx, log)));
  return sql as unknown as Sql;
}

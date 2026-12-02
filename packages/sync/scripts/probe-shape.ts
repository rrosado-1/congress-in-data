/**
 * A short, field-name-agnostic summary of a JSON document, for the probe's run log: every path
 * (arrays as [], objects used as maps as {*}), the types seen there and how often, array lengths,
 * and for strings either their few distinct values or the patterns they follow (letters as A,
 * digits as 9: "HSAG" is AAAA, "hsag03" is aaaa99). It reads nothing into the data, so it can
 * describe a file whose fields aren't known yet, like congress-legislators' committee files.
 */

/** Strings with at most this many distinct values at a path are listed in full. */
const FEW_VALUES = 12;
/** An object with more keys than this, whose values are all of one kind, is summarized as a map. */
const MAP_MIN_KEYS = 20;

type Kind = "string" | "number" | "boolean" | "null" | "object" | "array";

interface PathStats {
  count: number;
  kinds: Map<Kind, number>;
  minLength?: number;
  maxLength?: number;
  strings?: Map<string, number>;
  mapKeys?: Map<string, number>;
  mapKeyCount?: number;
}

const kindOf = (v: unknown): Kind => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "object" ? "object" : (typeof v as Kind));

/** Letters as A (upper) or a (lower), digits as 9, runs of other characters kept. "hsag03" -> "aaaa99". */
export function pattern(value: string): string {
  if (value.length > 24) return `text(${value.length > 200 ? "200+" : value.length > 80 ? "81-200" : "25-80"} chars)`;
  return value.replace(/[A-Z]/g, "A").replace(/[a-z]/g, "a").replace(/[0-9]/g, "9");
}

function isMap(obj: Record<string, unknown>): boolean {
  const values = Object.values(obj);
  if (values.length <= MAP_MIN_KEYS) return false;
  const kinds = new Set(values.map(kindOf));
  return kinds.size === 1;
}

function bump<K>(m: Map<K, number>, k: K, n = 1): void {
  m.set(k, (m.get(k) ?? 0) + n);
}

function walk(value: unknown, path: string, stats: Map<string, PathStats>): void {
  let s = stats.get(path);
  if (!s) stats.set(path, (s = { count: 0, kinds: new Map() }));
  s.count += 1;
  const kind = kindOf(value);
  bump(s.kinds, kind);
  if (kind === "string") {
    s.strings ??= new Map();
    bump(s.strings, value as string);
  } else if (kind === "array") {
    const list = value as unknown[];
    s.minLength = Math.min(s.minLength ?? Infinity, list.length);
    s.maxLength = Math.max(s.maxLength ?? 0, list.length);
    for (const item of list) walk(item, `${path}[]`, stats);
  } else if (kind === "object") {
    const obj = value as Record<string, unknown>;
    if (isMap(obj)) {
      s.mapKeys ??= new Map();
      for (const key of Object.keys(obj)) bump(s.mapKeys, pattern(key));
      s.mapKeyCount = (s.mapKeyCount ?? 0) + Object.keys(obj).length;
      for (const v of Object.values(obj)) walk(v, `${path}{*}`, stats);
    } else {
      for (const [key, v] of Object.entries(obj)) walk(v, `${path}.${key}`, stats);
    }
  }
}

function top<K>(m: Map<K, number>, n: number): [K, number][] {
  return [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, n);
}

/** One line per path, in document order. `$` is the root. */
export function describeShape(doc: unknown, maxLines = 200): string[] {
  const stats = new Map<string, PathStats>();
  walk(doc, "$", stats);
  const lines: string[] = [];
  for (const [path, s] of stats) {
    const kinds = top(s.kinds, 6)
      .map(([k, n]) => (n === s.count ? k : `${k}×${n}`))
      .join("|");
    let line = `${path}: ${kinds} (${s.count})`;
    if (s.minLength !== undefined) line += ` length ${s.minLength === s.maxLength ? s.minLength : `${s.minLength}-${s.maxLength}`}`;
    if (s.mapKeys) line += ` map of ${s.mapKeyCount} keys, key patterns ${top(s.mapKeys, 6).map(([p, n]) => `${p}×${n}`).join(" ")}`;
    if (s.strings) {
      if (s.strings.size <= FEW_VALUES) {
        line += ` values ${top(s.strings, FEW_VALUES).map(([v, n]) => `${JSON.stringify(v)}×${n}`).join(" ")}`;
      } else {
        const patterns = new Map<string, number>();
        for (const [v, n] of s.strings) bump(patterns, pattern(v), n);
        line += ` ${s.strings.size} distinct, patterns ${top(patterns, 5).map(([p, n]) => `${p}×${n}`).join(" ")}`;
      }
    }
    lines.push(line);
    if (lines.length >= maxLines) {
      lines.push(`... ${stats.size - maxLines} more paths`);
      break;
    }
  }
  return lines;
}

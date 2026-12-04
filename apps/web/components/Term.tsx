import Link from "next/link";
import type { ReactNode } from "react";
import { glossaryTerm, termIn, termInTitle, type GlossaryTerm } from "@/lib/glossary";

/**
 * A small "?" after a term that opens its plain-English definition in place, with a link to Key
 * terms on /methodology. Built on <details>, so it works without JavaScript and needs no ids. Not
 * for use inside a link (the feed's rows are links).
 */
export function TermHint({ term, align }: { term: GlossaryTerm; align?: "right" }) {
  return (
    // A <details> can't sit inside a <p>: use these in a div, li or td.
    <details className="term">
      <summary aria-label={`What is ${term.term.toLowerCase().startsWith("i*") ? "I*" : term.term.toLowerCase()}?`}>?</summary>
      <span className={align === "right" ? "gpop r" : "gpop"} role="note">
        <b>{term.term}.</b> {term.def} <Link href={`/methodology#term-${term.key}`}>Key terms</Link>
      </span>
    </details>
  );
}

/** `children` followed by the hint for glossary term `k`. */
export function Term({ k, children, align }: { k: string; children: ReactNode; align?: "right" }) {
  const term = glossaryTerm(k);
  return (
    <span className="termw">
      {children}
      {term ? <TermHint term={term} align={align} /> : null}
    </span>
  );
}

/** A vote question or action text, with a hint when it names a glossary term ("On the Cloture Motion"). */
export function Explained({ text, also }: { text: string; also?: string | null }) {
  const term = termIn(text) ?? termInTitle(also);
  return (
    <span className="termw">
      {text}
      {term ? <TermHint term={term} /> : null}
    </span>
  );
}

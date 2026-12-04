/**
 * Plain-English definitions of the procedural terms readers meet in vote questions and bill
 * actions. Each has an anchor in /methodology's Key terms (`term-<key>`); the Term component shows
 * the definition in place. Pure data plus a matcher, so it's easy to test.
 */

export interface GlossaryTerm {
  key: string;
  /** The term as a heading: "Cloture". */
  term: string;
  /** One or two sentences, plain. */
  def: string;
  /** Finds the term in a vote question or action text. */
  match?: RegExp;
  /**
   * Finds the term in a vote's title, for the few procedures a title names when the question
   * doesn't ("Providing for consideration…" is a rule). Kept narrow: a bill's title can say
   * "table" or "veto" without any such vote happening.
   */
  titleMatch?: RegExp;
}

export const GLOSSARY: GlossaryTerm[] = [
  {
    key: "roll-call",
    term: "Roll call",
    def: "A recorded vote that lists how each member voted. Each chamber numbers its roll calls in order through each session; voice votes aren't recorded this way.",
  },
  {
    key: "cloture",
    term: "Cloture",
    def: "A Senate vote to end debate so a final vote can happen. On bills it needs 60 senators (three-fifths of the Senate); on nominations, a simple majority.",
    match: /\bcloture\b/i,
  },
  {
    key: "suspend-rules",
    term: "Suspend the rules",
    def: "A House shortcut for measures with wide support: debate is short and no amendments are allowed, but passing takes two-thirds of those voting.",
    match: /\bsuspend the rules\b/i,
  },
  {
    key: "previous-question",
    term: "Ordering the previous question",
    def: "A House vote to end debate and vote on a rule or measure as written. If it fails, the minority can offer changes, so it usually splits along party lines.",
    match: /\bprevious question\b/i,
  },
  {
    key: "rule",
    term: "Rule",
    def: "A House resolution that sets how a bill will be debated: for how long and which amendments are allowed. Adopting the rule comes before debating the bill itself.",
    match: /\bproviding for (?:further )?consideration\b|^rule for debating\b/i,
    titleMatch: /^providing for (?:further )?consideration\b/i,
  },
  {
    key: "recommit",
    term: "Motion to recommit",
    def: "A motion, usually from the minority just before a House bill's final vote, to send the bill back to committee instead of passing it.",
    match: /\brecommit\b/i,
  },
  {
    key: "table",
    term: "Motion to table",
    def: "A vote to set a matter aside. Tabling a motion, appeal or amendment ends it without a vote on the matter itself.",
    match: /\btable\b/i,
  },
  {
    key: "proceed",
    term: "Motion to proceed",
    def: "A Senate vote to take up a measure or start debating it. It can need cloture first if senators object.",
    match: /\bmotion to proceed\b/i,
  },
  {
    key: "discharge",
    term: "Discharge",
    def: "Taking a measure out of a committee's hands so the whole chamber can act on it. In the House this usually follows a petition signed by a majority of members.",
    match: /\bdischarge/i,
  },
  {
    key: "concur",
    term: "Concur in an amendment",
    def: "A vote to accept the other chamber's changes to a measure. Once both chambers have passed the same text, it can go to the President.",
    match: /\bconcur\b/i,
  },
  {
    key: "conference-report",
    term: "Conference report",
    def: "The version of a measure agreed by negotiators from both chambers. Each chamber then votes on it as written.",
    match: /\bconference report\b/i,
  },
  {
    key: "veto-override",
    term: "Veto override",
    def: "A vote to make a bill law despite the President's veto. It needs two-thirds of those voting in each chamber.",
    match: /\bveto\b|\bobjections of the president\b/i,
    titleMatch: /\bobjections of the president\b/i,
  },
  {
    key: "waive",
    term: "Motion to waive",
    def: "A Senate vote to set aside a budget rule that would otherwise block a measure or amendment. It usually needs 60 votes.",
    match: /\bwaive\b/i,
  },
  {
    key: "point-of-order",
    term: "Point of order",
    def: "A claim that a step breaks the chamber's rules. The presiding officer rules on it, and members can vote to overturn or set aside that ruling.",
    match: /\bpoint of order\b/i,
  },
  {
    key: "calendar",
    term: "Union Calendar and House Calendar",
    def: "The House's lists of measures reported by committees and waiting for the floor: the Union Calendar for ones that spend or raise money, the House Calendar for others. Being listed doesn't schedule a vote.",
    match: /\b(union|house) calendar\b/i,
  },
  {
    key: "en-bloc",
    term: "En bloc",
    def: "Several items, such as amendments or nominations, decided together in one vote.",
    match: /\ben bloc\b/i,
  },
  {
    key: "independents",
    term: "I* (independents)",
    def: "An independent counted with the party they caucus with. A party marked with * (Democrats*) includes them.",
  },
];

const BY_KEY = new Map(GLOSSARY.map((t) => [t.key, t]));

export function glossaryTerm(key: string): GlossaryTerm | undefined {
  return BY_KEY.get(key);
}

/**
 * The glossary term a vote question or action text names first, so "On Motion to Table the Motion
 * to Recommit" gives the motion to table.
 */
export function termIn(text: string | null | undefined): GlossaryTerm | undefined {
  if (!text) return undefined;
  let best: { term: GlossaryTerm; at: number } | undefined;
  for (const t of GLOSSARY) {
    const at = t.match ? text.search(t.match) : -1;
    if (at >= 0 && (!best || at < best.at)) best = { term: t, at };
  }
  return best?.term;
}

/** A term a vote's title names (a rule, a veto override), for when its question names none. */
export function termInTitle(title: string | null | undefined): GlossaryTerm | undefined {
  if (!title) return undefined;
  return GLOSSARY.find((t) => t.titleMatch?.test(title));
}

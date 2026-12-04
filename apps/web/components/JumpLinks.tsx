/** "On this page" links to a long page's sections; it stays in view under the header on wide screens. */
export function JumpLinks({ links }: { links: { href: string; label: string }[] }) {
  if (links.length < 2) return null;
  return (
    <nav className="jump" aria-label="On this page">
      {links.map((l) => (
        <a key={l.href} href={l.href}>
          {l.label}
        </a>
      ))}
    </nav>
  );
}

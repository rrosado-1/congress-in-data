export function Placeholder({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <section>
      <h1>{title}</h1>
      <p className="note">Placeholder. The design for this page is in progress.</p>
      {children}
    </section>
  );
}

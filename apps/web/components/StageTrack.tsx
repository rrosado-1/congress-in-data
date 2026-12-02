import type { TrackStep } from "@/lib/bill-view";

/**
 * The bill page's stage tracker: each step of the usual path, the current one marked. Steps of a
 * bill whose stage isn't derived yet ("unknown") are drawn empty, with no "not yet" for screen
 * readers, since the bill may have reached them.
 */
export function StageTrack({ steps }: { steps: TrackStep[] }) {
  return (
    <ol className="stages" aria-label="Stages">
      {steps.map((s) => (
        <li key={s.stage} data-state={s.state} aria-current={s.state === "current" ? "step" : undefined}>
          <i aria-hidden="true" />
          <span>
            {s.label}
            {s.state === "done" ? <span className="sr"> (done)</span> : s.state === "todo" ? <span className="sr"> (not yet)</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** The list's small tracker (the mockup's dots and lines); the stage is also given in words beside it. */
export function MiniTrack({ steps }: { steps: TrackStep[] }) {
  return (
    <div className="track" aria-hidden="true">
      {steps.map((s, i) => (
        <span key={s.stage} style={{ display: "contents" }}>
          {i > 0 ? <b className={on(s) ? "on" : undefined} /> : null}
          <i className={on(s) ? "on" : undefined} />
        </span>
      ))}
    </div>
  );
}

function on(s: TrackStep): boolean {
  return s.state === "done" || s.state === "current";
}

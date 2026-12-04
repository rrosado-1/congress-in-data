import { BILL_STAGES, type TrackStep } from "@/lib/bill-view";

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

/** Shorter step names for lists, where the tracker sits beside the stage in words. */
const SHORT: Partial<Record<TrackStep["stage"], string>> = {
  referred: "In committee",
  reported: "Reported",
  passed_one_chamber: "Passed one chamber",
  passed_both: "Passed both",
  presented: "To the President",
  became_law: "Law",
  veto_overridden: "Overridden",
  failed: "Failed",
  sent_to_states: "To the states",
};

function shortLabel(s: TrackStep): string {
  // failedTrack names the chamber a failed bill passed ("Passed the House"); keep that.
  if (s.label !== BILL_STAGES[s.stage]) return s.label.replace(/^Passed the /, "Passed ");
  return SHORT[s.stage] ?? s.label;
}

/**
 * The lists' tracker: the same steps as the bill page, smaller, with short names. On a phone only
 * the current step keeps its name. Screen readers get "Step 2 of 6: In committee".
 */
export function MiniTrack({ steps }: { steps: TrackStep[] }) {
  const at = steps.findIndex((s) => s.state === "current");
  return (
    <>
      {at >= 0 ? <span className="sr">{`Step ${at + 1} of ${steps.length}: ${steps[at]!.label}.`}</span> : null}
      <ol className="stages mini" aria-hidden="true">
        {steps.map((s) => (
          <li key={s.stage} data-state={s.state}>
            <i />
            <span>{shortLabel(s)}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

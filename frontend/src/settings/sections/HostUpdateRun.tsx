import type { HostUpdateRun, UpdateStatus } from "../../api/index.js";
import { isHostUpdateRunFinished } from "../hostUpdateRunState.js";
import { showSlowInstallHint, SLOW_INSTALL_HINT, updatePhaseText } from "../updatePhaseText.js";
import { SecondaryButton } from "../../ui/primitives.js";

// Issue #4351 — a host row's safe update: the current step, then what became
// of the sessions that were running on the host.

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function summary(
  run: HostUpdateRun,
  status: UpdateStatus | undefined,
  errorShownAbove: boolean,
): string {
  switch (run.phase) {
    case "waiting":
      return run.waitingFor.length > 0
        ? `Waiting for ${plural(run.waitingFor.length, "step")} to finish`
        : "Waiting";
    case "updating":
      return status?.elapsedSeconds === undefined ? "Updating" : updatePhaseText(status);
    case "checking":
      return `Checking ${plural(run.sessionCount ?? 0, "session")}`;
    case "failed":
      if (run.blocked) return "Not updated, steps are still running";
      // The host row's own failure line already gives this reason.
      return errorShownAbove ? "Not updated" : `Update failed: ${run.error}`;
    case "done": {
      const total = run.sessionCount ?? 0;
      if (total === 0) return "Updated";
      if (run.lost.length > 0) return `Updated, ${run.lost.length} of ${total} sessions lost`;
      if (run.unchecked.length > 0) return "Updated";
      return total === 1
        ? "Updated, the session is still running"
        : `Updated, all ${total} sessions still running`;
    }
  }
}

export function HostUpdateRunStatus({
  run,
  status,
  errorShownAbove = false,
  onForce,
  onDismiss,
}: {
  run: HostUpdateRun;
  /** The agent's own update status, for the step and the time it has taken. */
  status?: UpdateStatus;
  errorShownAbove?: boolean;
  onForce: () => void;
  onDismiss: () => void;
}) {
  const bad = run.phase === "failed" || run.lost.length > 0;
  return (
    <div
      data-testid="host-update-run"
      role="status"
      style={{ flexBasis: "100%", fontSize: "0.65625rem", color: "var(--dim)" }}
    >
      <span style={{ color: bad ? "var(--y)" : undefined }}>
        {summary(run, status, errorShownAbove)}
      </span>
      {run.phase === "updating" && status && showSlowInstallHint(status) && (
        <div>{SLOW_INSTALL_HINT}</div>
      )}
      {run.blocked && (
        <ul style={{ margin: "4px 0", paddingLeft: 18 }}>
          {run.waitingFor.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ul>
      )}
      {run.lost.length > 0 && <div>Lost: {run.lost.map((s) => s.name).join(", ")}</div>}
      {run.unchecked.length > 0 && (
        <div>Could not be checked: {run.unchecked.map((s) => s.name).join(", ")}</div>
      )}
      {isHostUpdateRunFinished(run) && (
        <span style={{ display: "inline-flex", gap: 8, marginLeft: 8 }}>
          {run.blocked && <SecondaryButton onClick={onForce}>Update anyway</SecondaryButton>}
          <SecondaryButton onClick={onDismiss}>Dismiss</SecondaryButton>
        </span>
      )}
    </div>
  );
}

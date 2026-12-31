// #4623 — a board card's lines about a feature build: its strip, the running
// parts and the stop it waits at; on a planned one, its start button; on a
// sub-issue one holds, the build it waits for.
import type { MouseEvent } from "react";
import type { Task } from "../api/index.js";
import {
  featurePartCount,
  featureProgress,
  featureRunningText,
  featureStopText,
  heldText,
  taskStepOf,
} from "../featureBuild.js";
import { useDashboardStore } from "../store/index.js";
import { needsYouReason } from "../github/taskMasterSummary.js";
import { PlannedBuild } from "./FeatureBuildControl.js";
import { epicUrl } from "./taskLanes.js";

export function FeatureBuildCardLines({
  task,
  onOpenEpic,
}: {
  task: Task;
  onOpenEpic: (e: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const taskStep = useDashboardStore(taskStepOf);
  if (task.featureBuildOf != null) {
    return (
      <div className="task-card-feature">
        <a
          className="task-card-feature-link"
          href={epicUrl(task) ?? undefined}
          target="_blank"
          rel="noreferrer"
          onClick={onOpenEpic}
        >
          {heldText(task.featureBuildOf)}
        </a>
      </div>
    );
  }
  if (!task.featureMode) return <PlannedBuild task={task} />;
  const running = featureRunningText(task, taskStep);
  const stop = featureStopText(task);
  return (
    <>
      {running && (
        <div className="task-card-feature task-card-feature-running" title={running}>
          {running}
        </div>
      )}
      {stop && (
        <div
          className="task-card-review-round task-card-review-round-capped"
          role="status"
          data-testid="feature-waiting"
        >
          {stop}
        </div>
      )}
    </>
  );
}

/** The strip at the top of a feature build's card: its parts are its only count. */
export function FeatureBuildStrip({ task }: { task: Task }) {
  const count = featurePartCount(task.featureParts);
  return (
    <div
      className={`task-card-feature-strip${needsYouReason(task) ? " is-waiting" : ""}`}
      data-testid="feature-strip"
    >
      <span className="task-card-feature-tag">Feature build</span>
      {count && (
        <>
          <span className="task-card-feature-bar" aria-hidden="true">
            <span style={{ width: `${(count.merged / count.total) * 100}%` }} />
          </span>
          <span>{featureProgress(task.featureParts)}</span>
        </>
      )}
    </div>
  );
}

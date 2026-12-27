// #4623 — a board card's lines about a feature build: the build's progress and
// what it waits for, or, on a sub-issue it holds, the build it is part of.
import type { MouseEvent } from "react";
import type { Task } from "../api/index.js";
import {
  featureProgress,
  featureStopText,
  featureWaitingText,
  heldText,
  isFeatureHeld,
} from "../featureBuild.js";
import { epicUrl } from "./taskLanes.js";

export function FeatureBuildCardLines({
  task,
  onOpenEpic,
}: {
  task: Task;
  onOpenEpic: (e: MouseEvent<HTMLAnchorElement>) => void;
}) {
  if (isFeatureHeld(task)) {
    return (
      <div className="task-card-feature">
        <a
          className="task-card-feature-link"
          href={epicUrl(task) ?? undefined}
          target="_blank"
          rel="noreferrer"
          onClick={onOpenEpic}
        >
          {heldText(task.featureBuildOf as number)}
        </a>
      </div>
    );
  }
  if (!task.featureMode) return null;
  const progress = featureProgress(task.featureParts);
  const waiting = featureWaitingText(task);
  return (
    <>
      <div className="task-card-feature">
        <span className="task-card-feature-tag">Feature build</span>
        {progress && <span>{progress}</span>}
      </div>
      {waiting && (
        <div
          className={`task-card-review-round${featureStopText(task) ? " task-card-review-round-capped" : ""}`}
          role="status"
          data-testid="feature-waiting"
        >
          {waiting}
        </div>
      )}
    </>
  );
}

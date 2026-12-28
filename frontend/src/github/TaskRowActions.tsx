import { useState } from "react";
import type { Task } from "../api/types.js";
import { useOpenTask } from "../hooks/useOpenTask.js";
import { useDashboardStore } from "../store/index.js";
import { canClaim, canRetry } from "../taskActionRules.js";
import { isFeatureHeld } from "../featureBuild.js";
import { ConfirmButton } from "../ui/ConfirmButton.js";
import {
  CheckIcon,
  PlayTriangleIcon,
  RefreshIcon,
  RotateIcon,
  TerminalPromptIcon,
  UndoIcon,
} from "../ui/icons.js";
import { IconButton } from "../ui/sidebar/IconButton.js";
import { useTaskActions } from "../useTaskActions.js";
import { parseWorkflowChange } from "../workflowChange.js";
import { taskReReviewEligible } from "./prNextStep.js";

const OFF_HINT = " — Task Master is off";

/**
 * A task's quick actions on a GitHub sidebar row (#2461), revealed on hover or
 * focus with the row's other `sb-row-actions`: Claim when ready, Back to Ready
 * when queued, Retry when
 * failed, Approve / Re-review while reviewing, Open session while it runs.
 * The same handlers as the task panel's `TaskActions` (`useTaskActions`), and
 * the same gating: Claim, Retry and Approve need Task Master on; Approve is
 * left out while a workflow change holds the task.
 *
 * Takes the task's id, not a row's `{ id, status }` summary: the decisions
 * need the whole task (its session, its review state), so a task the store
 * has not loaded shows nothing rather than a guess.
 *
 * Approve is one tap from a list, so it arms first (#3011's precedent). What a
 * row can't host — a tracking epic's "close it anyway?", and what to do with
 * open review findings — opens the task, whose detail asks.
 */
export function TaskRowActions({
  taskId,
  onError,
}: {
  taskId: number;
  /** Where an action's failure is shown: the row has no line of its own. */
  onError: (message: string | null) => void;
}) {
  const task = useDashboardStore((s) => s.tasks.find((t) => t.id === taskId));
  if (!task) return null;
  return <TaskRowButtons task={task} onError={onError} />;
}

function TaskRowButtons({
  task,
  onError,
}: {
  task: Task;
  onError: (message: string | null) => void;
}) {
  const tmOn = useDashboardStore((s) => s.taskMasterEnabled);
  const openTask = useOpenTask();
  const actions = useTaskActions(task, { onError });
  // Which action is in flight: its button spins (`busy`, which also ignores
  // clicks) rather than going inert, and the row's other actions wait.
  const [running, setRunning] = useState<
    "claim" | "unclaim" | "retry" | "reReview" | "approve" | null
  >(null);
  const run = async <T,>(name: NonNullable<typeof running>, action: () => Promise<T>) => {
    setRunning(name);
    try {
      return await action();
    } finally {
      setRunning(null);
    }
  };
  const waiting = (name: NonNullable<typeof running>) => running !== null && running !== name;
  const hint = tmOn ? "" : OFF_HINT;
  const openSession = (sessionId: number) => (
    <IconButton
      label="Open session"
      onClick={() => useDashboardStore.getState().requestOpenSession(sessionId)}
    >
      <TerminalPromptIcon size={14} />
    </IconButton>
  );

  switch (task.status) {
    case "ready":
      if (isFeatureHeld(task)) return null;
      return (
        <IconButton
          label={`Claim task${hint}`}
          busy={running === "claim"}
          disabled={!canClaim(task, tmOn) || waiting("claim")}
          onClick={() => void run("claim", actions.claim)}
        >
          <PlayTriangleIcon size={14} />
        </IconButton>
      );
    case "failed":
    case "cancelled":
      if (isFeatureHeld(task)) return null;
      return (
        <IconButton
          label={`Retry task${hint}`}
          busy={running === "retry"}
          disabled={!canRetry(task, tmOn) || waiting("retry")}
          onClick={() => void run("retry", actions.retry)}
        >
          <RotateIcon size={14} />
        </IconButton>
      );
    case "reviewing":
      return (
        <>
          {taskReReviewEligible(task) && (
            <IconButton
              label="Re-review task"
              busy={running === "reReview"}
              disabled={waiting("reReview")}
              onClick={() => void run("reReview", actions.reReview)}
            >
              <RefreshIcon size={14} />
            </IconButton>
          )}
          {!parseWorkflowChange(task.workflowChange) && (
            <ConfirmButton
              compact
              variant="neutral"
              title={`Approve task${hint}`}
              disabled={!tmOn || running !== null}
              onConfirm={() =>
                void run("approve", () => actions.approve()).then((outcome) => {
                  if (outcome !== "tracking-epic" && outcome !== "open-threads") return;
                  // Guidance, not a failure: a notice, and the task's detail,
                  // whose Approve asks to close the epic anyway.
                  useDashboardStore.getState().pushToast({
                    kind: "info",
                    message:
                      outcome === "open-threads"
                        ? "Review findings are still open: approve it from the task."
                        : "This task tracks an epic with open sub-issues: approve it from the task.",
                  });
                  openTask(task.id);
                })
              }
            >
              <CheckIcon size={13} />
            </ConfirmButton>
          )}
        </>
      );
    case "claimed":
      // Queued, so normally session-less; one with a session has started.
      if (task.sessionId != null && !task.retryHostId) return openSession(task.sessionId);
      return (
        <IconButton
          label="Back to Ready"
          busy={running === "unclaim"}
          disabled={waiting("unclaim")}
          onClick={() => void run("unclaim", actions.unclaim)}
        >
          <UndoIcon size={14} />
        </IconButton>
      );
    case "in_progress":
      return task.sessionId != null ? openSession(task.sessionId) : null;
    default:
      return null;
  }
}

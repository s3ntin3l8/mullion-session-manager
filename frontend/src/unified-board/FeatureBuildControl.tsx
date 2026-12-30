// #4623 — "Build as one feature" for an epic: beside its "Do next"
// (EpicDoNext.tsx), on the card of a planned feature build, and among the
// actions of its task (TaskActions.tsx).
import { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../api/index.js";
import type { Task } from "../api/index.js";
import { featureControlState, plannedBuildText } from "../featureBuild.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import { Button } from "../ui/sidebar/Button.js";
import { ErrorText } from "../ui/ErrorText.js";
import { Modal } from "../ui/Modal.js";
import { ThemedPortal } from "../ui/ThemedPortal.js";

const issueRepo = (task: Task) => task.htmlUrl?.match(/\/([^/]+\/[^/]+)\/issues\/\d+$/)?.[1];

/** The start button among a task's actions: a planned epic's, or a cancelled one's. */
export function TaskFeatureStart({ task }: { task: Task }) {
  const repo = issueRepo(task);
  const number = task.issueNumber;
  if (!repo || number === null) return null;
  if (!plannedBuildText(task) && task.status !== "cancelled") return null;
  return (
    <FeatureBuildControl
      repo={repo}
      number={number}
      className="notif-gate-btn notif-gate-approve"
    />
  );
}

/** A planned epic's line and start button; on a cancelled one, the button alone. */
export function PlannedBuild({ task }: { task: Task }) {
  const repo = issueRepo(task);
  const number = task.issueNumber;
  const restart = useDashboardStore(
    (s) =>
      task.status === "cancelled" &&
      s.taskMasterEnabled &&
      !!repo &&
      number !== null &&
      featureControlState(s.tasks, repo, number).canStart,
  );
  const planned = plannedBuildText(task);
  if (!planned && !restart) return null;
  return (
    // A card opens on a click; the button and its dialog must not.
    <div className="task-card-feature" onClick={(e) => e.stopPropagation()}>
      {planned && <span>{planned}</span>}
      {repo && number !== null && <FeatureBuildControl repo={repo} number={number} />}
    </div>
  );
}

export function FeatureBuildControl({
  repo,
  number,
  openSubIssues,
  size = "sm",
  className = "epic-donext-btn",
}: {
  repo: string;
  number: number;
  /** The epic's open sub-issues, when the caller knows them from GitHub. */
  openSubIssues?: number;
  size?: "sm" | "md";
  /** The `sm` button's style. */
  className?: string;
}) {
  const state = useDashboardStore(
    useShallow((s) => featureControlState(s.tasks, repo, number, openSubIssues)),
  );
  const enabled = useDashboardStore((s) => s.taskMasterEnabled);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  if (!enabled || (!state.canStart && !confirming)) return null;
  const label = "Build as one feature";

  const open = () => {
    setError(null);
    setConfirming(true);
  };
  const close = () => {
    if (!busy) setConfirming(false);
  };
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.startFeatureBuild(repo, number);
      await useDashboardStore.getState().refreshTasks();
      setConfirming(false);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const Btn = size === "md" ? Button : "button";
  return (
    <>
      <Btn
        type="button"
        {...(size === "md" ? { variant: "primary" as const } : { className })}
        aria-haspopup="dialog"
        title={`${label}: epic #${number}`}
        onClick={open}
      >
        {label}
      </Btn>
      {confirming && (
        <ThemedPortal>
          <Modal
            onClose={close}
            closeDisabled={busy}
            title={`${label}: #${number}`}
            initialFocusRef={cancelRef}
            footer={
              <>
                <button
                  ref={cancelRef}
                  type="button"
                  className="notif-gate-btn"
                  aria-disabled={busy}
                  onClick={close}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="notif-gate-btn notif-gate-approve"
                  aria-disabled={busy}
                  onClick={() => void confirm()}
                >
                  {label}
                </button>
              </>
            }
          >
            <div className="feature-confirm">
              <p>
                {state.count === 1
                  ? "1 open sub-issue is included."
                  : `${state.count} open sub-issues are included.`}
              </p>
              <p>They are no longer claimed one by one.</p>
              <p>Nothing reaches the default branch before you approve the whole feature.</p>
              {error && <ErrorText>{error}</ErrorText>}
            </div>
          </Modal>
        </ThemedPortal>
      )}
    </>
  );
}

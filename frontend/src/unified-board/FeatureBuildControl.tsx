// #4623 — "Build as one feature" and "Stop feature build" for an epic, in the
// same three places as its "Do next" (EpicDoNext.tsx renders it).
import { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../api/index.js";
import { featureControlState } from "../featureBuild.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import { Button } from "../ui/sidebar/Button.js";
import { ErrorText } from "../ui/ErrorText.js";
import { Modal } from "../ui/Modal.js";
import { ThemedPortal } from "../ui/ThemedPortal.js";

export function FeatureBuildControl({
  repo,
  number,
  openSubIssues,
  size = "sm",
}: {
  repo: string;
  number: number;
  /** The epic's open sub-issues, when the caller knows them from GitHub. */
  openSubIssues?: number;
  size?: "sm" | "md";
}) {
  const state = useDashboardStore(
    useShallow((s) => featureControlState(s.tasks, repo, number, openSubIssues)),
  );
  const enabled = useDashboardStore((s) => s.taskMasterEnabled);
  const [confirming, setConfirming] = useState<"start" | "stop" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const offered = state.build ? (state.canStop ? "stop" : null) : state.canStart ? "start" : null;
  if (!enabled || (!offered && !confirming)) return null;
  const action = confirming ?? offered;
  const label = action === "stop" ? "Stop feature build" : "Build as one feature";

  const open = () => {
    setError(null);
    setConfirming(offered);
  };
  const close = () => {
    if (!busy) setConfirming(null);
  };
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (confirming === "stop") await api.stopFeatureBuild(repo, number);
      else await api.startFeatureBuild(repo, number);
      await useDashboardStore.getState().refreshTasks();
      setConfirming(null);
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
        {...(size === "md"
          ? { variant: action === "start" ? ("primary" as const) : ("secondary" as const) }
          : { className: "epic-donext-btn" })}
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
              {confirming === "stop" ? (
                <p>The sub-issues can then be claimed one by one again.</p>
              ) : (
                <>
                  <p>
                    {state.count === 1
                      ? "1 open sub-issue is included."
                      : `${state.count} open sub-issues are included.`}
                  </p>
                  <p>They are no longer claimed one by one.</p>
                  <p>Nothing reaches the default branch before you approve the whole feature.</p>
                </>
              )}
              {error && <ErrorText>{error}</ErrorText>}
            </div>
          </Modal>
        </ThemedPortal>
      )}
    </>
  );
}

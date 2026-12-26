import { useState } from "react";
import { api } from "../api/index.js";
import { sessionTarget } from "../api/target.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import { pullReasonMessage } from "./gitReasons.js";

export interface FinishPullProps {
  projectId: number;
  sessionId?: number;
  hostId?: string;
  /** The finish action's answer in words, or null when the checkout is now
   * pulled. Not called while files still wait for confirmation. */
  onDone: (message: string | null) => void;
  /** Accessible name, where several of these buttons can be on screen. */
  label?: string;
}

async function refreshGit(projectId: number, ownCheckout: boolean): Promise<void> {
  const store = useDashboardStore.getState();
  store.bumpGitRefreshTrigger();
  void store.refreshGitRefs([projectId]);
  if (!ownCheckout) return;
  // Past the backend's short status cache, so the dirty count clears at once.
  const status = await api.getProjectGitStatus(projectId, { fresh: true }).catch(() => undefined);
  if (status === undefined) return;
  useDashboardStore.setState((s) => ({
    gitStatuses: { ...s.gitStatuses, [projectId]: status ?? null },
  }));
}

/** "Finish pull" for a pull that was cut off (#4549). Files that match neither
 * version are listed first, and overwritten only after a second click. Give it
 * a `key` per checkout: the list belongs to one. */
export function FinishPull({ projectId, sessionId, hostId, onDone, label }: FinishPullProps) {
  const [files, setFiles] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);

  const finish = async (confirm?: string[]) => {
    setPending(true);
    try {
      const result = await api.postProjectGitPull(
        projectId,
        hostId === undefined ? sessionTarget(sessionId) : { hostId },
        { confirm },
      );
      if (result.reason === "interrupted" && result.files?.length) {
        setFiles(result.files);
        return;
      }
      setFiles(null);
      await refreshGit(projectId, sessionId === undefined && hostId === undefined);
      onDone(result.pulled ? null : pullReasonMessage(result.reason, result.detail));
    } catch (err) {
      setFiles(null);
      onDone(describeError(err, "Pull request failed — try again."));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="finish-pull">
      {files && (
        <>
          <div>These files match neither version and will be overwritten or deleted:</div>
          <ul className="finish-pull-files">
            {files.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        </>
      )}
      <button
        type="button"
        className="git-panel-fetch-btn"
        aria-label={label}
        disabled={pending}
        onClick={() => void finish(files ?? undefined)}
      >
        {pending ? "Finishing…" : files ? "Overwrite and finish pull" : "Finish pull"}
      </button>
      {files && (
        <button
          type="button"
          className="git-panel-fetch-btn"
          disabled={pending}
          onClick={() => setFiles(null)}
        >
          Cancel
        </button>
      )}
    </div>
  );
}

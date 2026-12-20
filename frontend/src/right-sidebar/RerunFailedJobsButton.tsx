import { useState } from "react";
import { ApiError } from "../api/client.js";
import { useDashboardStore } from "../store/index.js";

/**
 * "Re-run failed jobs" for a task parked on a timed-out or flaky CI check. The
 * server allows one request per head, so once it is spent the button reads
 * "Re-run requested" and stays disabled. Never fires on its own.
 */
export function RerunFailedJobsButton({
  taskId,
  requested,
}: {
  taskId: number;
  requested: boolean;
}) {
  const rerun = useDashboardStore((s) => s.rerunFailedJobsTask);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const click = async () => {
    setBusy(true);
    setError(null);
    try {
      await rerun(taskId);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to re-run the jobs");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <button
        type="button"
        className="notif-gate-btn"
        disabled={busy || requested}
        data-testid="rerun-failed-jobs"
        onClick={() => void click()}
      >
        {requested ? "Re-run requested" : "Re-run failed jobs"}
      </button>
      {error && <div role="alert">{error}</div>}
    </div>
  );
}

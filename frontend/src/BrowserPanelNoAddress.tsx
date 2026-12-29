import { useEffect, useState } from "react";
import { api } from "./api/index.js";
import type { DockControl } from "./api/index.js";
import { INSTALLING_LABEL, targetKey, useBranchPreview } from "./hooks/useBranchPreview.js";
import { useDashboardStore } from "./store/index.js";

/**
 * #4840 — the Browser pane of a project with no dev server address: its
 * running branch previews, else a start button when a dock control serves
 * them. `message` is the settings hint, kept for a detected dev server or when
 * there is neither.
 */
export function BrowserPanelNoAddress({
  projectId,
  detected,
  message,
}: {
  projectId: number;
  detected: boolean;
  message: string;
}) {
  const previews = useDashboardStore((s) => s.previews);
  const sessions = useDashboardStore((s) => s.sessions);
  const branch = useDashboardStore(
    (s) => s.projects.find((p) => p.id === projectId)?.currentBranch,
  );
  const running = previews.filter(
    (p) =>
      p.kind === "project" &&
      p.projectId === projectId &&
      p.branch &&
      p.upstreamPort != null &&
      sessions.some((s) => s.id === p.sessionId && s.status === "active"),
  );
  // null until the dock config has answered.
  const [controls, setControls] = useState<DockControl[] | null>(null);
  const { open, starting, installing } = useBranchPreview(projectId);

  useEffect(() => {
    void useDashboardStore.getState().refreshPreviews();
    let cancelled = false;
    api
      .listProjectDock(projectId)
      .then((list) => !cancelled && setControls(list))
      // Without the config there is no start to offer: the hint stands.
      .catch(() => !cancelled && setControls([]));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (running.length === 0 && controls === null) return <div>Loading…</div>;
  const canStart = !!branch && !!controls?.some((c) => c.preview === true);
  const key = branch ? targetKey({ kind: "branch", branch }) : "";
  return (
    <>
      {(detected || (running.length === 0 && !canStart)) && <div>{message}</div>}
      {running.map((p) => (
        <button
          key={p.slug}
          type="button"
          className="browser-panel-go"
          style={{ marginTop: 8, marginRight: 8 }}
          onClick={() =>
            useDashboardStore
              .getState()
              .requestOpenPreview({ projectId, slug: p.slug, branch: p.branch! })
          }
        >
          Open preview of {p.branch}
        </button>
      ))}
      {running.length === 0 && canStart && (
        <button
          type="button"
          className="browser-panel-go"
          style={{ marginTop: 8 }}
          disabled={starting.has(key)}
          onClick={() => void open({ kind: "branch", branch, isCurrent: true }, null)}
        >
          {installing.has(key)
            ? INSTALLING_LABEL
            : starting.has(key)
              ? "Starting preview…"
              : `Start preview of ${branch}`}
        </button>
      )}
    </>
  );
}

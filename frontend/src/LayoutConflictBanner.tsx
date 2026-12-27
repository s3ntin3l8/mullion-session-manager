import { useDashboardStore } from "./store/index.js";
import { WarningTriangleIcon } from "./ui/icons.js";

// #4427 — a layout save was refused because another window saved first. Listed
// per workspace, since the refused save can be the one flushed on leaving it.
export function LayoutConflictBanner() {
  const conflicts = useDashboardStore((s) => s.layoutConflicts);
  const workspaces = useDashboardStore((s) => s.workspaces);
  const resolve = useDashboardStore((s) => s.resolveLayoutConflict);
  return workspaces
    .filter((w) => conflicts[w.id])
    .map((w) => (
      <div key={w.id} className="workspace-load-banner" role="alert">
        <WarningTriangleIcon size={16} style={{ color: "var(--o)", flexShrink: 0 }} />
        <span className="backend-down-title">"{w.name}" was changed in another window</span>
        <span className="backend-down-subtext">your layout was not saved</span>
        <button className="workspace-load-retry" onClick={() => void resolve(w.id, "load")}>
          Load that version
        </button>
        <button className="workspace-load-retry" onClick={() => void resolve(w.id, "keep")}>
          Keep mine
        </button>
      </div>
    ));
}

import { LayersIcon } from "./ui/icons.js";

// The dock task-detail panel is retired (#2963): the right sidebar's
// TaskDetailView is the task detail. This stays registered as the `task-detail`
// dockview component so a saved layout that still names one does not make
// fromJSON drop the whole layout (TasksPanelRedirect.tsx has the walk-through).
// Restore normally closes it first (panelUtils.ts closeLegacyPanels). This
// stub is what mounts if that sweep misses; its button does the same by hand.
// The live pop-out is a different key (`task-popout`) and does not use this.
export function TaskDetailPanelRedirect({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="tasks-panel-redirect">
      <LayersIcon size={20} />
      <div className="tasks-panel-redirect-title">This task moved to the sidebar</div>
      <div className="tasks-panel-redirect-hint">
        Task detail now lives in the right sidebar. This panel can be closed.
      </div>
      <button type="button" className="tasks-panel-redirect-open" onClick={onOpen}>
        Open the task
      </button>
    </div>
  );
}

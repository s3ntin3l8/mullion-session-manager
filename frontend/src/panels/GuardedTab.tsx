import { useEffect } from "react";
import { DockviewDefaultTab, type IDockviewPanelHeaderProps } from "dockview-react";
import { panelHoldsDraft, requestClosePanel } from "../lib/fileDrafts.js";

// dockview's default tab, with its close routes sent through
// requestClosePanel: the ✕ and middle-click (closeActionOverride), and
// Delete/Backspace on a focused tab, which dockview handles itself by calling
// api.close() with no hook to replace it.
export function GuardedTab(props: IDockviewPanelHeaderProps) {
  const { api } = props;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const tab = event.target;
      if (!(tab instanceof HTMLElement) || !tab.classList.contains("dv-tab")) return;
      const own = tab.querySelector<HTMLElement>("[data-guarded-tab]");
      // With nothing unsaved, dockview's own handler also moves tab focus.
      if (own?.dataset.guardedTab !== api.id || !panelHoldsDraft(api.id)) return;
      event.preventDefault();
      // Capture phase, so dockview's listener on the tab list never runs.
      event.stopPropagation();
      requestClosePanel(api);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [api]);
  return (
    <DockviewDefaultTab
      {...props}
      data-guarded-tab={api.id}
      closeActionOverride={() => requestClosePanel(api)}
    />
  );
}

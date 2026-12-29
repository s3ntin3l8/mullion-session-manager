import { useCallback, useEffect, useSyncExternalStore } from "react";
import { DockviewDefaultTab, type IDockviewPanelHeaderProps } from "dockview-react";
import { panelHoldsDraft, requestClosePanel } from "../lib/fileDrafts.js";

// dockview's default tab, with its close routes sent through
// requestClosePanel: the ✕ and middle-click (closeActionOverride), and
// Delete/Backspace on a focused tab, which dockview handles itself by calling
// api.close() with no hook to replace it. The tooltip keeps a title readable
// once the tab is too narrow for it and cuts it to an ellipsis (xterm.css).
export function GuardedTab(props: IDockviewPanelHeaderProps) {
  const { api } = props;
  const title = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        const disposable = api.onDidTitleChange(onChange);
        return () => disposable.dispose();
      },
      [api],
    ),
    () => api.title,
  );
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
      // The same neighbour dockview would focus, taken while the tab is still
      // there: after a Discard it is what keeps focus on the tab list.
      const tabs = [...(tab.parentElement?.querySelectorAll<HTMLElement>(".dv-tab") ?? [])];
      const at = tabs.indexOf(tab);
      const neighbour = tabs[at + 1] ?? tabs[at - 1];
      requestClosePanel({
        id: api.id,
        close: () => {
          api.close();
          if (!neighbour?.isConnected) return;
          neighbour.tabIndex = 0;
          neighbour.focus();
        },
      });
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [api]);
  return (
    <DockviewDefaultTab
      {...props}
      title={title}
      data-guarded-tab={api.id}
      closeActionOverride={() => requestClosePanel(api)}
    />
  );
}

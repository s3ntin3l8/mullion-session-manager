import { useEffect, useState } from "react";
import { useDashboardStore } from "../store/index.js";

// #4427 — follows activeWorkspaceId, but on a switch only after the server's
// current copy of that workspace has been fetched (or given up on), so the
// restore never starts from a list loaded before another window saved.
export function useFreshWorkspace(activeWorkspaceId: number | null): number | null {
  const [shownId, setShownId] = useState(activeWorkspaceId);
  // The first workspace is restored from the list the page has just loaded.
  if (shownId === null && activeWorkspaceId !== null) setShownId(activeWorkspaceId);

  useEffect(() => {
    if (shownId === null || activeWorkspaceId === null || shownId === activeWorkspaceId) return;
    // A fetch that resolves after another switch is ignored.
    let superseded = false;
    void useDashboardStore
      .getState()
      .fetchWorkspaceForRestore(activeWorkspaceId)
      .then(() => {
        if (!superseded) setShownId(activeWorkspaceId);
      });
    return () => {
      superseded = true;
    };
  }, [activeWorkspaceId, shownId]);

  return shownId;
}

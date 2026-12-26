import { useMemo } from "react";
import { useDashboardStore } from "../store/index.js";
import { buildGitDecorations } from "../lib/treeGitDecorations.js";
import type { CheckoutRef } from "../api/target.js";
import type { GitStatus } from "../api/index.js";

// What a file tree should show for git: the project's working-tree status, or —
// for a tree rooted at a session's own worktree — that session's. Both are
// already kept fresh by the store's git polling. The store holds nothing for a
// named host's checkout, so that tree passes in the status it read itself.
export function useTreeGitDecorations(
  projectId: number,
  checkout: CheckoutRef,
  hostFiles?: GitStatus["files"],
) {
  const storeFiles = useDashboardStore((s) =>
    checkout === undefined
      ? s.gitStatuses[projectId]?.files
      : typeof checkout === "number"
        ? s.sessionGitStatuses[checkout]?.files
        : undefined,
  );
  const files = typeof checkout === "string" ? hostFiles : storeFiles;
  return useMemo(() => buildGitDecorations(files), [files]);
}

/** Ask for fresh statuses (deduplicated while one is in flight) — after
 * something the tree itself did changed the working tree. A named host's status
 * is re-read by whoever shows it, on the refresh trigger. */
export function refreshGitStatuses(checkout?: CheckoutRef): void {
  const state = useDashboardStore.getState();
  if (typeof checkout === "string") state.bumpGitRefreshTrigger();
  else void state.refreshGitStatuses();
}

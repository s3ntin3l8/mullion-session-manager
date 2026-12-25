import type { GitStatus } from "../api/index.js";
import { pullReasonMessage } from "./gitReasons.js";

// At a detached HEAD git reports no ahead/behind (both read 0), so the backend
// sends how far HEAD is behind the default branch separately.

/** Commits to show as `↓N`: behind the tracking branch, or at a detached HEAD
 * behind the default branch. */
export function commitsBehind(status: GitStatus): number {
  return status.detached ? (status.detached.behind ?? 0) : status.behind;
}

/** What `commitsBehind` is counted against. */
export function behindBase(status: GitStatus): string {
  return status.detached ? "the default branch" : "origin";
}

/** Why Pull has nothing to do for this checkout, or null when it does. */
export function pullBlockedReason(status: GitStatus): string | null {
  if (status.detached) return pullReasonMessage("detached-head");
  return status.behind === 0 ? "Already up to date with tracking branch" : null;
}

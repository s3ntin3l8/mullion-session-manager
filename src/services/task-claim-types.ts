import type { withLiveStatus } from "./session-live-info.js";

// Shared by dispatchClaimedTask's and dispatchQueuedRetry's identical "cap" branches.
export function capDetail(limit: number): string {
  return `At capacity: ${limit} task(s) already running`;
}

export type DispatchTaskOutcome =
  | { ok: true; session: Awaited<ReturnType<typeof withLiveStatus>>; seedDelivered: boolean }
  | {
      ok: false;
      reason:
        | "not-queued"
        | "cap"
        | "worktree-failed"
        | "spawn-failed"
        | "placement-refused"
        // Issue #2006 — the task's required host exists but is not eligible
        // right now; the task stays `claimed` and is looked at again.
        | "placement-held"
        // Issue #2364 — an open GitHub `blocked_by` dependency; the task
        // stays `claimed` until the blocker closes.
        | "blocked-held"
        // Issue #3341 — local Codex `/hooks` trust is pending; the task
        // stays `claimed` until the user approves Mullion's hooks in codex.
        | "codex-trust-held";
      detail?: string;
      /** Only set for "cap" — the concurrency limit that was hit. */
      limit?: number;
    };

// Issue #2569 — what every Task Master worker launch needs of its host: a
// worktree and an initial prompt tied to the task. Placement skips a host
// whose agent is known to lack them; the launch gate refuses the rest.
export const TASK_LAUNCH_NEEDS = {
  requiredOperations: ["sessions", "git-worktrees"],
  requiredLaunchOptions: ["initialPrompt", "taskId"],
} as const;

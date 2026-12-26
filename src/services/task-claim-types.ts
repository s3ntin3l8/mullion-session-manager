import type { StartedOverlapGate } from "./task-file-overlap.js";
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
        // Issue #4016 — the chosen host is at its per-host worker limit; the
        // task stays `claimed` with a capacity wait on it (`hostId`, `limit`).
        | "host-cap"
        // Issue #4332 — another dispatch is still creating a worktree there.
        | "host-busy"
        // Issue #4239 — reviews plus running first-round workers reach
        // `maxInReview`; a fresh start waits.
        | "review-cap"
        // Issue #4215 — the task's project is at its task limit; the task
        // stays `claimed` with a capacity wait on it (`limit`).
        | "project-cap"
        | "worktree-failed"
        | "spawn-failed"
        | "placement-refused"
        // Issue #2006 — the task's required host exists but is not eligible
        // right now; the task stays `claimed` and is looked at again.
        | "placement-held"
        // Issue #2364 — an open GitHub `blocked_by` dependency; the task
        // stays `claimed` until the blocker closes.
        | "blocked-held"
        // #4619 — a part of a running feature build.
        | "feature-held"
        // #4354 — a started task is changing a file this task's issue names.
        | "file-overlap-held"
        // Issue #3341 — local Codex `/hooks` trust is pending; the task
        // stays `claimed` until the user approves Mullion's hooks in codex.
        | "codex-trust-held"
        // Issue #4020 — the agent's Runway quota ran out after the task was
        // queued; the task stays `claimed` until the quarantine lifts.
        | "quota-held";
      detail?: string;
      /** Only set for "cap", "host-cap", "project-cap" and "review-cap" — the concurrency limit that was hit. */
      limit?: number;
      /** Only set for "host-cap" — the host that is full. */
      hostId?: string;
    };

// Issue #2569 — what every Task Master worker launch needs of its host: a
// worktree and an initial prompt tied to the task. Placement skips a host
// whose agent is known to lack them; the launch gate refuses the rest.
export const TASK_LAUNCH_NEEDS = {
  requiredOperations: ["sessions", "git-worktrees"],
  requiredLaunchOptions: ["initialPrompt", "taskId"],
  // Issue #4016 — a task worker counts against its host's worker cap, so
  // placement steers around a full host. (Manual sessions pass no such flag.)
  respectTaskSlots: true,
} as const;

/** Issue #4332 — what the dispatch sweep tells, and is told by, a dispatch. */
export type DispatchHooks = {
  /** Is another dispatch still creating a worktree on this host? */
  isHostBusy?: (hostId: string) => boolean;
  /** The slot is taken and the slow host work starts now. */
  onReserved?: (hostId: string) => void;
  /** #4354 — the sweep's shared view of the files started tasks hold. */
  fileOverlap?: StartedOverlapGate;
};

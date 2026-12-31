import type { OverlapGate } from "./task-file-overlap.js";
import type { withLiveStatus } from "./session-live-info.js";

// Shared by dispatchClaimedTask's and dispatchQueuedRetry's identical "cap" branches.
export function capDetail(limit: number): string {
  return `At capacity: ${limit} task(s) already running`;
}

/** How a first start (dispatchClaimedTask) or a queued retry (dispatchQueuedRetry) ended. */
export type DispatchTaskOutcome =
  | { ok: true; session: Awaited<ReturnType<typeof withLiveStatus>>; seedDelivered: boolean }
  | {
      ok: false;
      reason:
        | "not-queued"
        // Retry only: no such task or project.
        | "not-found"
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
        | "quota-held"
        // Issue #4351 — retry only: its host is being updated, a capacity wait.
        | "host-updating"
        // Retry only, from here on.
        | "no-worktree"
        | "remote-not-supported"
        // Issue #3194 — the retry is waiting for its original host (the
        // preserved branch lives there and is not on origin). The task stays
        // `claimed` and is looked at again on the next sweep; it is NOT failed
        // after 6h (the give-up does not apply to this wait).
        | "retry-waiting"
        // Issue #3194 — a RE-PLACED retry whose checkout could not be prepared
        // on the replacement host (the clone failed). This is the ONE such
        // failure that does NOT fail the row: the retry stays `claimed` and the
        // next sweep tries the clone again, so the 6-hour give-up ends it (the
        // branch is on origin, so failing the task frees something). Its own
        // reason, not "worktree-failed", which comes from the RESUME and always
        // fails the row.
        | "checkout-failed";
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
export interface BlockerReads {
  /** The repository and token the caller already resolved. */
  known?: { owner: string; repo: string; token: string };
  /** Asked before a read; false keeps the stored answer (a per-sweep cap). */
  mayRead?: () => boolean;
}

export type DispatchHooks = {
  /** Is another dispatch still creating a worktree on this host? */
  isHostBusy?: (hostId: string) => boolean;
  /** The slot is taken and the slow host work starts now. */
  onReserved?: (hostId: string) => void;
  /** #4354 — the sweep's shared view of the files started tasks hold. */
  fileOverlap?: OverlapGate;
  /** What the sweep already knows for the blocker check, and its cap. */
  blockers?: BlockerReads;
};

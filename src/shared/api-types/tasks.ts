// Shared API types for tasks.
//
// Type-only: no runtime code, and no import from outside src/shared/ (an
// import back from types.ts would be a cycle).

/** Which host's worker slot a task holds, on every GET /api/tasks row. */
export interface TaskWorkerSlot {
  /**
   * The host an `in_progress` task holds its worker slot on
   * (`tasks.worker_host_id`). Null for any other status, and for a running
   * task from before the column existed.
   */
  workerHostId: string | null;
}

/** #4629 — who of a feature build holds a worker slot, on every task row. */
export interface TaskFeatureSlots {
  /** A feature build whose orchestrator has ended its turn and holds no slot. */
  featureWorkerIdle?: boolean;
  /** A branch a worker has been on, queued again. Stale once the task ends. */
  resumeQueued?: boolean;
  /** #4629 — a feature build's part children that hold a slot now. */
  workingParts?: TaskWorkingPart[];
  /** #4623 — the parts of a feature build's plan, in plan order. */
  featureParts?: TaskFeaturePart[];
  /** #4623 — the epic whose feature build holds this sub-issue, else null. */
  featureBuildOf?: number | null;
}

/** #4623 — one part of a feature build (`task_parts`), as the board shows it. */
export interface TaskFeaturePart {
  key: string;
  title: string;
  state: "planned" | "working" | "review" | "merged" | "dropped";
  issueNumber: number | null;
  /** A tier or an exact model name; null means the Tasks step's tier. */
  model: string | null;
  sessionId: number | null;
  prNumber: number | null;
  prUrl: string | null;
}

/** A part's child session in a turn, on the host whose slot it holds. */
export interface TaskWorkingPart {
  sessionId: number;
  key: string;
  title: string;
  hostId: string;
}

/** Issue #4177 — what the current worker session was started for, on every task row. */
export interface TaskWorkerRound {
  /** Null without a worker session, or for one with no recorded round. */
  workerRoundReason: UsageRoundReason | null;
  workerRoundModel: string | null;
}

/** Issue #4176 — what spawned a task's session. "part" is a feature build's
 * child that builds one part (#4817). */
export type UsageRoundReason =
  | "claim"
  | "review"
  | "suggestions"
  | "ci"
  | "pr-comment"
  | "conflict"
  | "rebase"
  | "retry"
  | "part";

export interface TaskSessionUsage {
  sessionId: number;
  taskId: number | null;
  role: "worker" | "reviewer" | "other";
  roundReason: UsageRoundReason;
  /** The part a feature build's child built; null if none was recorded. */
  partTitle: string | null;
  agent: string;
  model: string | null;
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
  /** When the transcript was last read; null if it never was (the zeros then mean "unknown"). */
  updatedAt: string | null;
  /** When the session was started. */
  startedAt: string;
  /** When it ended; null while it runs, or when that was not recorded. */
  endedAt: string | null;
}

/** A review with no session of its own (Hermes), as far as the task stores its times. */
export interface TaskExternalReview {
  startedAt: string;
  endedAt: string | null;
  running: boolean;
}

/** GET /api/tasks/:id/usage */
export interface TaskUsage {
  sessions: TaskSessionUsage[];
  /** Only the latest Hermes run: earlier ones are not stored. */
  externalReviews: TaskExternalReview[];
  byRoundReason: Partial<
    Record<
      UsageRoundReason,
      Pick<
        TaskSessionUsage,
        "inputTokens" | "cacheCreationInputTokens" | "cacheReadInputTokens" | "outputTokens"
      >
    >
  >;
}

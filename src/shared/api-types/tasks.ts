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

/** Issue #4176 — what spawned a task's session. */
export type UsageRoundReason =
  "claim" | "review" | "suggestions" | "ci" | "pr-comment" | "conflict" | "rebase" | "retry";

export interface TaskSessionUsage {
  sessionId: number;
  taskId: number | null;
  role: "worker" | "reviewer" | "other";
  roundReason: UsageRoundReason;
  agent: string;
  model: string | null;
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
  /** When the transcript was last read; null if it never was (the zeros then mean "unknown"). */
  updatedAt: string | null;
}

/** GET /api/tasks/:id/usage */
export interface TaskUsage {
  sessions: TaskSessionUsage[];
  byRoundReason: Partial<
    Record<
      UsageRoundReason,
      Omit<
        TaskSessionUsage,
        "sessionId" | "taskId" | "role" | "roundReason" | "agent" | "model" | "updatedAt"
      >
    >
  >;
}

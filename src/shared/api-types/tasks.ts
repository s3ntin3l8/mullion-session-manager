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

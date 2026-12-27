// Which of a project's missing issues task-watcher.ts reads back this sweep.

import type { FastifyBaseLogger } from "fastify";

// Issues that drop out of the open+labeled set get an individual GET check per
// project per sweep. Bounded so a repo where someone bulk-closes dozens of
// labeled issues at once can't turn one poll cycle into dozens of extra GitHub
// requests; the remainder is checked on later sweeps, because each sweep starts
// after the last task the previous one read. #490a — applied INDEPENDENTLY to
// the close-sync candidate list and the unlabel-sync candidate list, not shared
// between them: sharing one budget would let either kind of churn starve the
// other out of a sweep entirely.
const MAX_READBACK_CHECKS_PER_SWEEP = 20;

export function createReadBackRotation(log: FastifyBaseLogger) {
  // Last task id read back, per project and list.
  const cursors = new Map<string, number>();

  return function nextReadBackBatch<T extends { id: number }>(
    projectId: number,
    sync: "close" | "unlabel",
    candidates: T[],
  ): T[] {
    if (candidates.length > MAX_READBACK_CHECKS_PER_SWEEP) {
      log.warn(
        { projectId, total: candidates.length, checking: MAX_READBACK_CHECKS_PER_SWEEP },
        `[task-watcher] more issues dropped out of the labeled set than this sweep checks for ${sync}-sync — remainder deferred to a later sweep`,
      );
    }
    const key = `${projectId}:${sync}`;
    const after = cursors.get(key) ?? 0;
    const sorted = [...candidates].sort((a, b) => a.id - b.id);
    const start = Math.max(
      0,
      sorted.findIndex((t) => t.id > after),
    );
    const batch = [...sorted.slice(start), ...sorted.slice(0, start)].slice(
      0,
      MAX_READBACK_CHECKS_PER_SWEEP,
    );
    if (batch.length > 0) cursors.set(key, batch[batch.length - 1].id);
    return batch;
  };
}

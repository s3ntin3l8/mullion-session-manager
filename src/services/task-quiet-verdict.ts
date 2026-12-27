// #4652 — a review verdict that is written but never followed by a `finished`
// signal (broken or lost agent hooks) is used once the reviewer has been quiet
// for a while. In memory only: a backend restart just starts the wait again.

import { createHash } from "node:crypto";
import { quietVerdictSeen } from "./task-late-findings-cache.js";
import type { SessionInfo } from "./pty-manager.js";
import { defaultDeriveStatusInfo, deriveSessionStatus } from "./session-status.js";
import type { ParsedReviewFindings } from "./task-prompt.js";

/** How long the file's content and the session's last output must both have
 * stayed the same. */
export const QUIET_VERDICT_MS = 2 * 60_000;

/**
 * Whether this tick may use the verdict without a `finished` signal. Call it on
 * every tick that reads the findings file.
 *
 * `lastActivityAt` is only compared with the value seen on the earlier tick,
 * never with `now`: it comes from the session host's clock, which may differ
 * from this one.
 */
export function isQuietVerdict(input: {
  taskId: number;
  sessionId: number;
  round: number;
  dbStatus: "active" | "killed" | "exited";
  info: SessionInfo | null;
  findings: string | null;
  parsed: ParsedReviewFindings | null;
  now: number;
}): boolean {
  const { taskId, sessionId, round, info, findings, parsed, now } = input;
  // `blocked` is every "waiting for a person" state: a permission, a plan
  // decision, a question, a gate.
  const { severity } = deriveSessionStatus({
    dbStatus: input.dbStatus,
    info: defaultDeriveStatusInfo(info),
  });
  // "Needs input" and the error statuses outrank the busy ones, so work still
  // in flight has to be read off the session itself.
  const working =
    severity === "busy" ||
    (info !== null &&
      (info.toolInFlight != null ||
        info.compactState === "compacting" ||
        info.subagentCount > 0 ||
        info.outstandingBackgroundTasks.length > 0));
  if (
    info === null ||
    findings === null ||
    !parsed?.structured ||
    working ||
    severity === "blocked"
  ) {
    quietVerdictSeen.delete(taskId);
    return false;
  }
  const contentHash = createHash("sha256").update(findings).digest("hex");
  const seen = quietVerdictSeen.get(taskId);
  if (
    seen?.sessionId !== sessionId ||
    seen.round !== round ||
    seen.contentHash !== contentHash ||
    seen.lastActivityAt !== info.lastActivityAt
  ) {
    quietVerdictSeen.set(taskId, {
      sessionId,
      round,
      contentHash,
      lastActivityAt: info.lastActivityAt,
      since: now,
    });
    return false;
  }
  return now - seen.since >= QUIET_VERDICT_MS;
}

/** Drops observations of tasks that are no longer being reviewed. */
export function pruneQuietVerdicts(reviewingTaskIds: ReadonlySet<number>): void {
  for (const taskId of [...quietVerdictSeen.keys()]) {
    if (!reviewingTaskIds.has(taskId)) quietVerdictSeen.delete(taskId);
  }
}

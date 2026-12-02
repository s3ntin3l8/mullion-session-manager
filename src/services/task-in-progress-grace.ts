// The in_progress sweep's rate-limit / grace branch (issue #3284).
//
// Side-effect order, preserved from the sweep:
//   1. recordRateLimitEvent, then stamp task.lastRateLimitAt, BEFORE any
//      grace check. `task` is a start-of-tick snapshot; the stamp is what
//      the check below reads.
//   2. parkRateLimitedTask BEFORE the reviewing-gate handoff. "continue"
//      means the sweep skips the gate this tick.

import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { resolveCommitsPastBase } from "./commits-past-base.js";
import type { SessionInfo } from "./pty-manager.js";
import type { SessionStatus } from "./session-status.js";
import {
  isRateLimitGraceActive,
  isTaskInRateLimitGrace,
  recordRateLimitEvent,
} from "./task-rate-limit-grace.js";
import { PARKABLE_RATE_LIMIT_STATUSES, parkRateLimitedTask } from "./task-rate-limit-park.js";

export async function decideInProgressRateLimit(args: {
  app: FastifyInstance;
  task: typeof tasks.$inferSelect;
  info: SessionInfo;
  sessionId: number;
  projectId: number;
  hostId: string;
  derivedStatus: SessionStatus;
  shellTail: boolean;
  graceMinutes: number;
}): Promise<"continue" | "fallthrough"> {
  const { app, task, info, derivedStatus, shellTail, graceMinutes, hostId } = args;
  // Capture first (Hermes review, round 2) — the rate_limit classification
  // lives on the task row (`lastRateLimitAt`) so it survives
  // `PtyManager.clearStaleErrorIfOlderThan` clearing the session's
  // in-memory `errorState`. Without capture, a long grace would silently
  // truncate the moment the session's error state TTLs. The function
  // returns the timestamp it just wrote (or null if no write) so the grace
  // check below can use it without re-reading the task row.
  const capturedAt = await recordRateLimitEvent(app, task.id, info);
  if (capturedAt !== null) {
    task.lastRateLimitAt = capturedAt;
  }
  // Gate the commits read behind the api_error / in-grace branches only. A
  // `finished` task (and a shell-tail handoff) is a real success signal —
  // `isRateLimitGraceActive` short-circuits on `errorState !== "api_error"`
  // and discards the result, so the work would be a doubled git-status
  // round-trip on every happy finished task per reconcile tick.
  if (derivedStatus === "finished" || shellTail) return "fallthrough";

  // In-grace (round 2): the durable lastRateLimitAt is recent. Two
  // sub-cases — the session's `errorState` may still be `api_error` (live)
  // or have been TTL-cleared (post-30min). The live (api_error) grace
  // check has its own pre-checks (errorState, errorDetail); a non-rate_limit
  // api_error short-circuits to false and falls through to the reviewing
  // gate. An overloaded/auth/etc. error therefore fails via the no-commits
  // gate, as before.
  const liveGrace = isRateLimitGraceActive(
    { errorState: info.errorState, errorDetail: info.errorDetail },
    { lastRateLimitAt: task.lastRateLimitAt },
    { graceMinutes, hasCommitsPastBase: false },
  );
  if (liveGrace) {
    await parkRateLimitedTask(app, task, args.sessionId, args.projectId);
    return "continue";
  }
  // Hermes review (PR #1027, round 3) — only durable-continue when there's
  // NO live `api_error` on the session. A session that captured a
  // `rate_limit` and then within the window hit a DIFFERENT `api_error`
  // must fall through to the gate and fail. The TTL-cleared case
  // (`errorState` idle) is the one that needs the durable signal.
  if (derivedStatus !== "api_error") {
    const inGrace = isTaskInRateLimitGrace(task, graceMinutes);
    if (inGrace) {
      // #2416 — "none" (resolved: no commits) and "unknown" (the worktree
      // could not be read) keep the task inside the grace window alike.
      const commits = await resolveCommitsPastBase(app, task, hostId);
      if (commits.state !== "ahead") {
        // No commits yet. Park until a parsed reset (#2940) only when the
        // turn is over. `working` is not the only in-flight status:
        // `compacting`, `subagent` and `background` outrank it, and so do
        // the awaiting_* prompts. The allowlist is the statuses where the
        // turn has ended. Anything else stays in grace.
        if (PARKABLE_RATE_LIMIT_STATUSES.has(derivedStatus)) {
          await parkRateLimitedTask(app, task, args.sessionId, args.projectId);
        }
        return "continue";
      }
      // hasCommits: the agent DID make progress between rate_limits —
      // advance to reviewing rather than staying in grace.
    }
  }
  return "fallthrough";
}

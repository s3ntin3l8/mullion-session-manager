// Budget-deadline salvage for an in_progress worker (issue #3284). Pulled out
// of task-reconciler.ts's worker sweep. The sweep still calls this BEFORE it
// decides to fail the task: a worker that already finished (or is waiting on
// a background shell) and has commits past base is not failed for the budget.

import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { resolveCommitsPastBase } from "./commits-past-base.js";
import type { SessionInfo } from "./pty-manager.js";
import {
  defaultDeriveStatusInfo,
  deriveSessionStatus,
  type DeriveSessionStatusInput,
} from "./session-status.js";
import { isShellTailHandoff, turnFinishedSinceClaim } from "./task-turn-signals.js";

export async function evaluateBudgetSalvage(args: {
  app: FastifyInstance;
  task: typeof tasks.$inferSelect;
  hostId: string;
  liveInfo: SessionInfo;
  dbStatus: DeriveSessionStatusInput["dbStatus"];
  taskMasterEnabled: boolean;
  nowMs: number;
}): Promise<{ salvage: boolean; heldNoCommits: boolean }> {
  const { app, task, hostId, liveInfo, taskMasterEnabled, nowMs } = args;
  const liveDerived = deriveSessionStatus({
    dbStatus: args.dbStatus,
    info: defaultDeriveStatusInfo(liveInfo),
  });
  // The handoff below only fires with Task Master enabled — salvaging
  // without it would skip the budget failure and then never hand off,
  // looping the task past its budget.
  //
  // #2416 — the verdict is three-state. "unknown" (the worktree could not
  // be read) is NOT "ahead", so a task whose commits cannot be verified is
  // not salvaged. Failing it here would throw away completed work; keeping
  // it alive instead needs a bounded-retry policy and is tracked separately.
  const tail = isShellTailHandoff(liveDerived.status, liveInfo, task, nowMs);
  if (!(
    tail ||
    (taskMasterEnabled &&
      liveDerived.status === "finished" &&
      turnFinishedSinceClaim(liveInfo, task))
  )) {
    return { salvage: false, heldNoCommits: false };
  }
  const verdict = (await resolveCommitsPastBase(app, task, hostId)).state;
  return {
    salvage: taskMasterEnabled && verdict === "ahead",
    // #3111 — say so when the budget ends a worker #3105 kept waiting.
    heldNoCommits: tail && verdict === "none",
  };
}

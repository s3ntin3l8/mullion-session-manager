// Where a task's worker would run if it were claimed right now — the Task
// Details panel's Host row, before the task has started.
//
// It runs the SAME placement the claim runs (task-claim.ts's
// `dispatchClaimedTask`): the effective requirement (the operator's host
// choice, then the issue body's `Platform:` / `Host:` / `Capability:` lines),
// the worker's and reviewer's agent CLIs, the task launch needs, unattended.
// A requirement goes through `resolveTargetHost`; no requirement goes through
// the project's own placement (pinned → its host, auto → scored). It writes
// and announces nothing, and it does not refresh remote host protocols (a
// network call): it is a reading of the fleet as the backend sees it NOW, so
// load can move it before the claim happens.
//
// One task is NOT a fresh claim: a `failed` task that still has a branch is
// retried by RESUMING that branch on the host its worker ran on
// (task-retry-host.ts), so a fresh placement's host would be the wrong answer.
// For that task this reports WHERE THE RETRY RESUMES — the worker's host — not
// a full prediction: whether that host is online, or whether the branch is on
// origin, is `decideRetryHost`'s own call at retry time and needs network
// reads this read deliberately does not make.

import type { FastifyInstance } from "fastify";
import type { PlacementMode } from "../shared/constants.js";
import type { TaskPlacementPreview } from "../shared/types.js";
import { describeTarget, previewPlacement, resolveTargetHost } from "./placement.js";
import { commandRequiredBin } from "./hook-adapters/index.js";
import { resolveAgentCommand, resolveReviewAgentCommand } from "./task-agent-resolve.js";
import { TASK_LAUNCH_NEEDS } from "./task-claim-types.js";
import { overloadWaitDetail, workerSlotWaitDetail } from "./task-worker-slots.js";
import { hostChoiceApplies } from "./task-config-edit.js";
import { effectivePlacementRequirement } from "./task-placement-resolve.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";

export type { TaskPlacementPreview };

export function previewTaskPlacement(
  app: FastifyInstance,
  task: {
    id: number;
    projectId: number;
    status: string;
    branchName: string | null;
    resumeQueued: boolean;
    sessionId: number | null;
    agent: string | null;
    reviewAgent: string | null;
    body: string | null;
    hostOverride: string | null;
  },
  project: {
    hostId: string;
    placement: PlacementMode;
    cwd: string;
    hostCwds: string | null;
    placementConstraints: string | null;
    defaultAgent: string | null;
    defaultReviewAgent: string | null;
  },
): TaskPlacementPreview {
  // A failed task that still has a branch is retried by resuming it on the
  // host the worker ran on (task-retry-host.ts), so a fresh placement — which
  // can pick a different host — is not where that retry runs.
  if (!hostChoiceApplies(task)) {
    const hostId = resolveTaskWorkerHost(app, task, project);
    return {
      hostId,
      reason: `the retry resumes the task's branch on ${hostId}`,
      source: "retry",
      placement: project.placement,
      // Still the task's requirement: decideRetryHost checks it before it
      // resumes the branch on the original host.
      requirement: effectivePlacementRequirement(task),
    };
  }

  const command = resolveAgentCommand(app, {
    taskAgent: task.agent,
    issueBody: task.body,
    projectDefaultAgent: project.defaultAgent,
  });
  const reviewCommand = resolveReviewAgentCommand(app, {
    taskReviewAgent: task.reviewAgent,
    issueBody: task.body,
    projectDefaultReviewAgent: project.defaultReviewAgent,
  });
  const requiredAgent = [command, reviewCommand]
    .map((c) => (c === null ? null : commandRequiredBin(c)))
    .filter((bin, i, all): bin is string => bin !== null && all.indexOf(bin) === i);
  const placementProject = {
    hostId: project.hostId,
    placement: project.placement,
    cwd: project.cwd,
    hostCwds: project.hostCwds,
    placementConstraints: project.placementConstraints,
  };

  const requirement = effectivePlacementRequirement(task);
  if (requirement !== null) {
    const source = task.hostOverride !== null ? "override" : "issue";
    const targeted = resolveTargetHost(app, {
      project: placementProject,
      target: requirement,
      unattended: true,
      requestedBy: source === "override" ? "the task's host choice" : "the task's requirement",
      requiredAgent,
      announce: false,
      ...TASK_LAUNCH_NEEDS,
    });
    if (targeted.ok) {
      const wait = overloadWaitDetail(app, targeted.decision.hostId);
      if (wait !== null) {
        return {
          hostId: null,
          reason: wait,
          source,
          placement: project.placement,
          requirement,
          wouldWait: true,
        };
      }
      return {
        hostId: targeted.decision.hostId,
        reason: targeted.decision.reason,
        source,
        placement: project.placement,
        requirement,
      };
    }
    return {
      hostId: null,
      reason: `requires ${describeTarget(app, requirement)}: ${targeted.detail}`,
      source,
      placement: project.placement,
      requirement,
      ...(targeted.transient ? { wouldWait: true } : {}),
    };
  }

  const decision = previewPlacement(app, {
    project: placementProject,
    unattended: true,
    requiredAgent,
    ...TASK_LAUNCH_NEEDS,
  });
  // Issue #4016 — every eligible host is at its worker limit: the task waits.
  if (decision.slotsFull !== undefined) {
    return {
      hostId: null,
      reason: workerSlotWaitDetail(decision.slotsFull, decision.overloaded),
      source: "project",
      placement: project.placement,
      requirement: null,
      wouldWait: true,
    };
  }
  if (decision.refusal !== undefined) {
    return {
      hostId: null,
      reason: decision.refusal.detail,
      source: "project",
      placement: project.placement,
      requirement: null,
      ...(decision.refusal.transient ? { wouldWait: true } : {}),
    };
  }
  // The same last check as dispatch: a fallback can name an overloaded host.
  const wait = overloadWaitDetail(app, decision.hostId);
  if (wait !== null) {
    return {
      hostId: null,
      reason: wait,
      source: "project",
      placement: project.placement,
      requirement: null,
      wouldWait: true,
    };
  }
  return {
    hostId: decision.hostId,
    reason: decision.reason,
    source: "project",
    placement: project.placement,
    requirement: null,
  };
}

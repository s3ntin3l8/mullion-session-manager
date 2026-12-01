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

import type { FastifyInstance } from "fastify";
import type { PlacementMode } from "../shared/constants.js";
import type { TaskPlacementPreview } from "../shared/types.js";
import { describeTarget, previewPlacement, resolveTargetHost } from "./placement.js";
import { commandAgentBin } from "./hook-adapters/index.js";
import { resolveAgentCommand, resolveReviewAgentCommand } from "./task-agent-resolve.js";
import { TASK_LAUNCH_NEEDS } from "./task-claim.js";
import { effectivePlacementRequirement } from "./task-placement-resolve.js";

export type { TaskPlacementPreview };

export function previewTaskPlacement(
  app: FastifyInstance,
  task: {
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
    .map((c) => (c === null ? null : commandAgentBin(c)))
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
      reason: `requires ${describeTarget(requirement)}: ${targeted.detail}`,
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
  return {
    hostId: decision.hostId,
    reason: decision.reason,
    source: "project",
    placement: project.placement,
    requirement: null,
  };
}

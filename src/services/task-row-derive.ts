import type { TaskFeaturePart, TaskWorkingPart } from "../shared/api-types/tasks.js";
import type { FastifyInstance } from "fastify";
import { FILE_OVERLAP_HOLD_PREFIX } from "../shared/constants.js";
import { issueDirectiveAgents } from "./task-agent-resolve.js";
import {
  parsePlacementRequirement,
  serializePlacementRequirement,
} from "./task-placement-resolve.js";
import { MAX_WORKER_NUDGES, nudgesThisSpell } from "./task-nudge.js";
import { connectionRetriesThisSpell, MAX_CONNECTION_RETRIES } from "./task-connection-lost.js";
import { withPrTitleFallback } from "./task-pr-title-fallback.js";
import { withPendingReviewReturn, type PendingReturnRow } from "./task-review-return-record.js";

// Derived fields layered onto a task row by routes/tasks.ts.

// The task detail dropdowns' view of the issue body's `Agent:` /
// `ReviewAgent:` directives, computed with the resolvers' own parsing — and
// its `Platform:` / `Host:` / `Capability:` requirement, which the claim only
// records on `placementRequirement` once it runs, so a not-yet-started task's
// Host row can say what it will need.
export function withIssueDirectives<T extends { body: string | null }>(
  app: FastifyInstance,
  row: T,
): T & {
  issueAgent: string | null;
  issueReviewAgent: string | null;
  issuePlacementRequirement: string | null;
} {
  return {
    ...row,
    ...issueDirectiveAgents(app, row.body),
    issuePlacementRequirement: serializePlacementRequirement(parsePlacementRequirement(row.body)),
  };
}

// #3179 — the continuation nudges of the CURRENT in_progress spell, for the
// board card. `nudgeCount` is this spell's only (a re-claimed task reads 0, so
// the card never shows a stale note); `nudgeLimit` spares the frontend a copy
// of the cap.
export function withNudge<
  T extends { claimedAt: Date | null; nudgeCount: number; lastNudgedAt: Date | null },
>(row: T): Omit<T, "lastNudgedAt"> & { nudgeLimit: number; lastNudgedAt: string | null } {
  const { lastNudgedAt, ...rest } = row;
  return {
    ...rest,
    nudgeCount: nudgesThisSpell(row),
    nudgeLimit: MAX_WORKER_NUDGES,
    lastNudgedAt: lastNudgedAt ? lastNudgedAt.toISOString() : null,
  };
}

// The continuations typed after a lost model connection in the current spell.
export function withConnectionRetry<
  T extends {
    claimedAt: Date | null;
    connectionRetryCount: number;
    connectionRetryAt: Date | null;
  },
>(row: T): Omit<T, "connectionRetryAt"> & { connectionRetryLimit: number } {
  const { connectionRetryAt: _, ...rest } = row;
  return {
    ...rest,
    connectionRetryCount: connectionRetriesThisSpell(row),
    connectionRetryLimit: MAX_CONNECTION_RETRIES,
  };
}

// The task's recent worker session ids (newest first), parsed from the raw
// comma list task-store selects, so the task timeline can still show a
// session after a park/return cleared `tasks.sessionId`.
export function withWorkerSessionIds<T extends { workerSessionIdsRaw: string | null }>(
  row: T,
): Omit<T, "workerSessionIdsRaw"> & { workerSessionIds: number[] } {
  const { workerSessionIdsRaw, ...rest } = row;
  const ids = (workerSessionIdsRaw ?? "")
    .split(",")
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => b - a);
  return { ...rest, workerSessionIds: ids };
}

// #4629/#4623 — the working children and the parts of a feature build, from
// task-store's JSON.
export function withWorkingParts<T extends { workingPartsRaw: string; featurePartsRaw: string }>(
  row: T,
): Omit<T, "workingPartsRaw" | "featurePartsRaw"> & {
  workingParts: TaskWorkingPart[];
  featureParts: TaskFeaturePart[];
} {
  const { workingPartsRaw, featurePartsRaw, ...rest } = row;
  return {
    ...rest,
    workingParts: JSON.parse(workingPartsRaw) as TaskWorkingPart[],
    featureParts: JSON.parse(featurePartsRaw) as TaskFeaturePart[],
  };
}

// A retry held for a file is not waiting for a host, so it gets no "Start
// fresh" offer. The column keeps the host for when the hold ends (#4567).
export function withoutHostWaitWhileFileHeld<
  T extends { failureReason: string | null; retryHostId: string | null },
>(row: T): T {
  return row.failureReason?.startsWith(FILE_OVERLAP_HOLD_PREFIX)
    ? { ...row, retryHostId: null }
    : row;
}

// Every derived field routes/tasks.ts layers onto a task row, in one call.
export function withTaskDerived<
  T extends {
    title: string;
    body: string | null;
    prTitle: string | null;
    prUrl: string | null;
    projectConventionalCommitTitles: boolean | null;
    claimedAt: Date | null;
    nudgeCount: number;
    lastNudgedAt: Date | null;
    connectionRetryCount: number;
    connectionRetryAt: Date | null;
    workerSessionIdsRaw: string | null;
    failureReason: string | null;
    retryHostId: string | null;
    workingPartsRaw: string;
    featurePartsRaw: string;
  } & PendingReturnRow,
>(app: FastifyInstance, row: T) {
  return withPendingReviewReturn(
    app,
    withWorkingParts(
      withWorkerSessionIds(
        withConnectionRetry(
          withNudge(
            withIssueDirectives(app, withPrTitleFallback(withoutHostWaitWhileFileHeld(row))),
          ),
        ),
      ),
    ),
  );
}

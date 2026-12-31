// #4623 — what the board reads off a feature build (an epic built as one task)
// and off the sub-issues it holds. The card, the task detail, the filter and
// the bell all take their wording from here.
import {
  DEFAULT_MODEL_SETTINGS,
  tierOf,
  TIER_LABELS,
  type ModelTier,
} from "../../src/shared/model-tiers.js";
import type { AppSettings, SessionStatus, Task } from "./api/index.js";

export type FeaturePart = NonNullable<Task["featureParts"]>[number];

const STOP_TEXT: Record<NonNullable<Task["featureStopKind"]>, string> = {
  plan: "Plan ready",
  preview: "Preview ready",
  question: "Question for you",
};

/** What a feature build calls its worker. */
export const ORCHESTRATOR = "Orchestrator";

/** The task detail's groups of parts, in the order shown. */
export const PART_GROUPS: ReadonlyArray<readonly [FeaturePart["state"], string]> = [
  ["working", "Being built"],
  ["review", "In review"],
  ["planned", "Planned"],
  ["merged", "Merged"],
  ["dropped", "Dropped"],
];

export const PART_STATE_TEXT: Record<FeaturePart["state"], string> = {
  planned: "planned",
  working: "being built",
  review: "in review",
  merged: "merged",
  dropped: "dropped",
};

type EpicCounts = Pick<Task, "featureMode" | "subIssueTotal" | "subIssueCompleted">;

const openSubCount = (t: Omit<EpicCounts, "featureMode">) =>
  (t.subIssueTotal ?? 0) - (t.subIssueCompleted ?? 0);

type QueueState = Pick<Task, "status" | "resumeQueued">;

const isQueuedResume = (t: Partial<QueueState>) => !!t.resumeQueued && t.status === "ready";

/** An epic with open sub-issues and no build: never run as one ordinary task. */
const isUnbuiltEpic = (t: EpicCounts & Partial<QueueState>) =>
  !t.featureMode && !isQueuedResume(t) && openSubCount(t) > 0;

/** Not claimed or retried by itself: a sub-issue a feature build holds, or an unbuilt epic. */
export const isFeatureHeld = (t: Pick<Task, "featureBuildOf"> & EpicCounts & Partial<QueueState>) =>
  t.featureBuildOf != null || isUnbuiltEpic(t);

export const heldText = (epic: number) => `Waits for the feature build of #${epic}`;

/** Why a held task offers no claim. */
export const heldReason = (t: Pick<Task, "featureBuildOf">) =>
  t.featureBuildOf != null ? heldText(t.featureBuildOf) : "Start it with Build as one feature";

const isUnstarted = (t: QueueState) =>
  !isQueuedResume(t) && (t.status === "backlog" || t.status === "ready");

/** Cancelled or failed: it can be built while it has no branch (task-feature-mode.ts). */
export const isEnded = (t: Pick<Task, "status">) =>
  t.status === "cancelled" || t.status === "failed";

/** An epic waiting for a person to build it: "Planned feature build · …", else null. */
export function plannedBuildText(
  t: EpicCounts & QueueState & Pick<Task, "archivedAt">,
): string | null {
  if (!isUnbuiltEpic(t) || !isUnstarted(t) || t.archivedAt) return null;
  const open = openSubCount(t);
  return `Planned feature build · ${open} open ${open === 1 ? "sub-issue" : "sub-issues"}`;
}

/** What a stopped feature build asks of a person, or null when it does not wait for one. */
export function featureStopText(
  t: Pick<Task, "featureMode" | "status" | "featureStopKind">,
): string | null {
  if (!t.featureMode || t.status !== "in_progress" || !t.featureStopKind) return null;
  return STOP_TEXT[t.featureStopKind];
}

/** What a feature build waits for, a person or its parts; null while it works. */
export function featureWaitingText(
  t: Pick<Task, "featureMode" | "status" | "featureStopKind" | "featureWorkerIdle"> &
    Pick<Task, "featureParts">,
): string | null {
  const stop = featureStopText(t);
  if (stop) return stop;
  if (!t.featureMode || t.status !== "in_progress" || !t.featureWorkerIdle) return null;
  const building = t.featureParts?.some((p) => p.state === "working" || p.state === "review");
  return building ? "Waiting for parts" : null;
}

/** The non-dropped parts, or null before there is a plan. Dropped parts do not count. */
export function featurePartCount(parts: Task["featureParts"]) {
  const counted = (parts ?? []).filter((p) => p.state !== "dropped");
  if (counted.length === 0) return null;
  const merged = counted.filter((p) => p.state === "merged").length;
  return { merged, total: counted.length };
}

/** "6 of 9 parts", or null before there is a plan. */
export function featureProgress(parts: Task["featureParts"]): string | null {
  const n = featurePartCount(parts);
  return n && `${n.merged} of ${n.total} ${n.total === 1 ? "part" : "parts"}`;
}

/** The Tasks step's tier, the one a part without a model of its own runs on. */
export const taskStepOf = (s: { settings?: Partial<Pick<AppSettings, "models">> }) =>
  s.settings?.models?.steps.task ?? DEFAULT_MODEL_SETTINGS.steps.task;

/** A part's tier or model name, only when it differs from the Tasks step's. */
export function partTierText(model: string | null | undefined, taskStep: ModelTier): string | null {
  const tier = tierOf(model);
  if (!model || tier === taskStep) return null;
  return tier ? TIER_LABELS[tier] : model;
}

/** The running part by title (with its own tier), "2 parts running" for several. */
export function featureRunningText(
  t: Pick<Task, "workingParts" | "featureParts">,
  taskStep: ModelTier,
): string | null {
  const running = t.workingParts;
  if (!running?.length) return null;
  if (running.length > 1) return `${running.length} parts running`;
  const { key, title } = running[0]!;
  const tier = partTierText(t.featureParts?.find((p) => p.key === key)?.model, taskStep);
  return tier ? `${title} · ${tier}` : title;
}

// The session states that only say whether the orchestrator's turn runs.
const TURN_STATES = new Set<SessionStatus>([
  "working",
  "idle",
  "finished",
  "subagent",
  "background",
  "compacting",
]);

/**
 * What the orchestrator's session strip says in place of the session's status:
 * null keeps the session's own (a permission prompt, an error), "" says nothing
 * (its turn is over and the task has moved on, to its review say).
 */
export function orchestratorStatus(
  t: Parameters<typeof featureWaitingText>[0],
  session: SessionStatus,
  needsYou: boolean,
): string | null {
  if (needsYou) return "Waiting for you";
  if (!TURN_STATES.has(session)) return null;
  if (t.status !== "in_progress") return "";
  return featureWaitingText(t) ?? "Working";
}

export function isIssueTask(t: Pick<Task, "htmlUrl" | "issueNumber">, repo: string, n: number) {
  return (
    t.issueNumber === n &&
    t.htmlUrl?.toLowerCase().endsWith(`/${repo.toLowerCase()}/issues/${n}`) === true
  );
}

/** The epic's feature-build task, if it has one. */
export function findFeatureTask(tasks: readonly Task[], repo: string, number: number) {
  return tasks.find((t) => t.featureMode && isIssueTask(t, repo, number));
}

const CLOSED = new Set(["done", "cancelled"]);
const BUSY = new Set(["in_progress", "reviewing"]);

/** Whether to offer a start, and how many sub-issues it takes in. */
export function featureControlState(
  tasks: readonly Task[],
  repo: string,
  number: number,
  openSubIssues?: number,
) {
  if (findFeatureTask(tasks, repo, number)) return { count: 0, canStart: false };
  const key = repo.toLowerCase();
  const children = tasks.filter(
    (t) => t.parentIssueNumber === number && t.parentIssueRepo?.toLowerCase() === key,
  );
  const epic = tasks.find((t) => isIssueTask(t, repo, number));
  const counted = children.find((t) => t.parentSubIssueTotal != null);
  const count =
    openSubIssues ??
    (epic && openSubCount(epic) > 0
      ? openSubCount(epic)
      : counted
        ? (counted.parentSubIssueTotal as number) - (counted.parentSubIssueCompleted ?? 0)
        : children.filter((t) => !CLOSED.has(t.status)).length);
  // The server's refusals that the board can see for itself (task-feature-mode.ts).
  const canStart =
    count > 0 &&
    (!epic || isUnstarted(epic) || (isEnded(epic) && !epic.branchName)) &&
    epic?.proposalState !== "proposed" &&
    !children.some((t) => BUSY.has(t.status)) &&
    !children.some((t) => t.parentIssueState === "closed");
  return { count, canStart };
}

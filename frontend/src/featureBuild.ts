// #4623 — what the board reads off a feature build (an epic built as one task)
// and off the sub-issues it holds. The card, the task detail, the filter and
// the bell all take their wording from here.
import type { SessionStatus, Task } from "./api/index.js";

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

/** A sub-issue of a running feature build: not claimed or dispatched by itself. */
export const isFeatureHeld = (t: Pick<Task, "featureBuildOf">) => t.featureBuildOf != null;

export const heldText = (epic: number) => `Part of the feature build of #${epic}`;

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

/** Merged and planned parts, or null before there is a plan. Dropped parts do not count. */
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

/** The part being built by title, "2 parts being built" for several. */
export function featureBuildingText(parts: Task["featureParts"]): string | null {
  const building = (parts ?? []).filter((p) => p.state === "working");
  if (building.length === 0) return null;
  return building.length === 1 ? building[0]!.title : `${building.length} parts being built`;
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

/** Offered only while the build's task is not running, and not once it has merged. */
export function canStopFeature(t: Task): boolean {
  const running =
    t.status === "in_progress" ||
    t.status === "reviewing" ||
    (t.status === "claimed" && t.sessionId !== null);
  return t.featureMode === true && !running && !(t.status === "done" && t.mergedAt !== null);
}

const CLOSED = new Set(["done", "cancelled"]);
const BUSY = new Set(["claimed", "in_progress", "reviewing"]);

/** Whether to offer a start or a stop, and how many sub-issues a start takes in. */
export function featureControlState(
  tasks: readonly Task[],
  repo: string,
  number: number,
  openSubIssues?: number,
) {
  const build = findFeatureTask(tasks, repo, number);
  if (build) return { build: true, canStop: canStopFeature(build), count: 0, canStart: false };
  const key = repo.toLowerCase();
  const children = tasks.filter(
    (t) => t.parentIssueNumber === number && t.parentIssueRepo?.toLowerCase() === key,
  );
  const epic = tasks.find((t) => isIssueTask(t, repo, number));
  const counted = children.find((t) => t.parentSubIssueTotal != null);
  const count =
    openSubIssues ??
    (counted
      ? (counted.parentSubIssueTotal as number) - (counted.parentSubIssueCompleted ?? 0)
      : children.filter((t) => !CLOSED.has(t.status)).length);
  // The server's refusals that the board can see for itself (task-feature-mode.ts).
  const canStart =
    count > 0 &&
    (!epic || epic.status === "backlog" || epic.status === "ready") &&
    epic?.proposalState !== "proposed" &&
    !children.some((t) => BUSY.has(t.status)) &&
    !children.some((t) => t.parentIssueState === "closed");
  return { build: false, canStop: false, count, canStart };
}

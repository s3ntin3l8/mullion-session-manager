// #4623 — what the board reads off a feature build (an epic built as one task)
// and off the sub-issues it holds. The card, the task detail, the filter and
// the bell all take their wording from here.
import type { Task } from "./api/index.js";

export type FeaturePart = NonNullable<Task["featureParts"]>[number];

const STOP_TEXT: Record<NonNullable<Task["featureStopKind"]>, string> = {
  plan: "Plan ready",
  preview: "Preview ready",
  question: "Question for you",
};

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

/** "6 of 9 parts", or null before there is a plan. Dropped parts do not count. */
export function featureProgress(parts: Task["featureParts"]): string | null {
  const counted = (parts ?? []).filter((p) => p.state !== "dropped");
  if (counted.length === 0) return null;
  const merged = counted.filter((p) => p.state === "merged").length;
  return `${merged} of ${counted.length} ${counted.length === 1 ? "part" : "parts"}`;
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

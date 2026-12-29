// #4854 — what GitHub shows of a feature build's sub-issues before its end: In
// review and one comment once their parts are in the feature branch, and both
// taken back when the build ends without a merge. Closing them after the final
// merge is task-feature-finish.ts. Best effort: nothing here throws.

import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { createComment } from "./github-write.js";
import { listIssueComments } from "./github.js";
import { fetchEpicSubIssues } from "./task-feature-context.js";
import { isIssueUrl } from "./task-feature-hold.js";
import { queueSubIssueStatus } from "./task-issue-status.js";
import { listTaskParts, type TaskPart } from "./task-parts.js";

type TaskRow = typeof tasks.$inferSelect;

export interface FeatureFinishPlan {
  /** Sub-issues the merged feature contains. */
  close: number[];
  /** Whether nothing of the epic is missing. */
  closeEpic: boolean;
}

/**
 * A sub-issue is built when its last planned part merged and the others merged
 * or were dropped, so a part dropped and planned again under a new key counts
 * once. `subIssues` are the epic's, those of the epic's own repository with
 * `number`, others with `null`.
 */
export function planFeatureFinish(
  parts: Pick<TaskPart, "issueNumber" | "state">[],
  subIssues: { number: number | null; open: boolean }[],
): FeatureFinishPlan {
  const built = (issue: number | null) => {
    const own = issue === null ? [] : parts.filter((p) => p.issueNumber === issue);
    return (
      own.at(-1)?.state === "merged" &&
      own.every((p) => p.state === "merged" || p.state === "dropped")
    );
  };
  const close = subIssues.flatMap((s) => (s.number !== null && built(s.number) ? [s.number] : []));
  const complete = parts.every(
    (p) => p.state === "merged" || (p.state === "dropped" && built(p.issueNumber)),
  );
  const left = subIssues.some((s) => s.open && (s.number === null || !close.includes(s.number)));
  return { close, closeEpic: complete && !left };
}

/** The issue numbers these parts have built. Not yet checked against GitHub. */
function builtIssues(parts: TaskPart[]): number[] {
  const numbers = new Set(parts.flatMap((p) => p.issueNumber ?? []));
  return planFeatureFinish(
    parts,
    [...numbers].map((number) => ({ number, open: true })),
  ).close;
}

// One write at a time per feature build, so a stop cannot overtake a merge.
const lanes = new Map<number, Promise<void>>();

const mergedNote = (epic: number | null) => `Merged into the feature branch of #${epic} in `;
const stoppedNote = (epic: number | null) =>
  `The feature build of #${epic} was stopped. This part is not on the default branch.`;

/** Whether the sub-issue is marked as built: the newer of the two comments says
 * so. GitHub keeps this, because a later plan edit changes what the parts say. */
async function isMarked(
  { token, ref }: Awaited<ReturnType<typeof fetchEpicSubIssues>>,
  epic: number | null,
  number: number,
): Promise<boolean> {
  const comments = await listIssueComments(token, ref.owner, ref.repo, number, 100);
  const last = comments.findLast(
    (c) => c.body.startsWith(mergedNote(epic)) || c.body === stoppedNote(epic),
  );
  return last !== undefined && last.body !== stoppedNote(epic);
}

/** Runs `write` for the direct sub-issues of the epic in its own repository,
 * all of them or those in `numbers`: a part's issue number is what an agent
 * wrote. */
function forSubIssues(
  app: FastifyInstance,
  task: TaskRow,
  numbers: number[] | null,
  write: (at: Awaited<ReturnType<typeof fetchEpicSubIssues>>, number: number) => Promise<void>,
): void {
  if (numbers?.length === 0) return;
  const failed = (err: unknown) =>
    app.log.warn({ err, taskId: task.id }, "feature build: could not update a sub-issue");
  const work = async () => {
    const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
    const epic = await fetchEpicSubIssues(app, task, project);
    for (const s of epic.subIssues) {
      if (numbers?.includes(s.number) === false || !isIssueUrl(s.html_url, epic.repo, s.number))
        continue;
      await write(epic, s.number).catch(failed);
    }
  };
  const next = (lanes.get(task.id) ?? Promise.resolve()).then(work).catch(failed);
  lanes.set(task.id, next);
  void next.then(() => {
    if (lanes.get(task.id) === next) lanes.delete(task.id);
  });
}

/**
 * Call after a write to the task's parts, with the parts as they were before
 * it: only the write that completes a sub-issue reaches GitHub. Nothing once the
 * feature has merged, when the sub-issue is about to be closed.
 */
export function noteBuiltSubIssues(app: FastifyInstance, task: TaskRow, before: TaskPart[]): void {
  // Read again: the caller's row can be older than a stop.
  const now = app.db.select().from(tasks).where(eq(tasks.id, task.id)).get();
  if (!now?.featureMode || now.mergedAt !== null) return;
  const parts = listTaskParts(app.db, task.id);
  const old = builtIssues(before);
  const fresh = builtIssues(parts).filter((number) => !old.includes(number));
  forSubIssues(app, task, fresh, async (at, number) => {
    if (await isMarked(at, task.issueNumber, number)) return;
    const { repo, token, ref } = at;
    const links = parts
      .filter((p) => p.issueNumber === number && p.state === "merged")
      .flatMap((p) => p.prUrl ?? []);
    // The comment first: it is the mark, so a failed one must leave no status.
    await createComment(
      token,
      ref.owner,
      ref.repo,
      number,
      `${mergedNote(task.issueNumber)}${links.join(" and ")}. This issue closes when the feature is merged.`,
    );
    await queueSubIssueStatus(app, { token, repo, number, projectId: task.projectId }, "in_review");
  });
}

/** The build ends without a merge: says so on the sub-issues marked above. */
export function noteFeatureBuildStopped(app: FastifyInstance, task: TaskRow): void {
  // A later plan can clear or move a merged part's issue number, so every
  // sub-issue is asked. A merged part itself stays, and without one none is marked.
  const merged = listTaskParts(app.db, task.id).some((p) => p.state === "merged");
  if (task.mergedAt !== null || !merged) return;
  forSubIssues(app, task, null, async (at, number) => {
    if (!(await isMarked(at, task.issueNumber, number))) return;
    const { repo, token, ref } = at;
    await Promise.all([
      queueSubIssueStatus(app, { token, repo, number, projectId: task.projectId }, null),
      createComment(token, ref.owner, ref.repo, number, stoppedNote(task.issueNumber)),
    ]);
  });
}

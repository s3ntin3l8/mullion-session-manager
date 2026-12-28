// Turns collected review nits (task-collected-nits.ts) into work: one issue per
// project once enough have piled up or the oldest has waited long enough.
// Mullion files it itself, as a proposal. See docs/tasks.md, "Collected nits".
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { collectedNits, tasks } from "../db/schema.js";
import { isGitHubRateLimited } from "./github-fetch.js";
import { createIssue } from "./github-write.js";
import { repoKey } from "./repo-key.js";
import { getStoredSettings } from "./settings.js";
import { nextBoardOrder } from "./task-store.js";
import { broadcastTaskEvent } from "./task-events.js";
import { CONVENTIONAL_COMMIT_TITLE_PATTERN } from "./task-prompt.js";
import { AUTO_APPROVED_NIT_SWEEP, approveProposal } from "./task-proposal-approve.js";

type Nit = typeof collectedNits.$inferSelect;

// GitHub refuses a body over 65536 characters. What does not fit stays
// unsealed for the next batch.
const MAX_BODY_LENGTH = 60_000;
const MAX_NIT_TEXT_LENGTH = 4_000;
const FAILURE_BACKOFF_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

// Per app, then project: when a failed filing may be tried again.
const retryAfter = new WeakMap<FastifyInstance, Map<number, number>>();

/** The reviewer's words as a quote: no directive line matches inside one, and
 * nothing in it can hide the body's own text or notify anyone. */
function quote(text: string): string {
  const clipped =
    text.length > MAX_NIT_TEXT_LENGTH ? `${text.slice(0, MAX_NIT_TEXT_LENGTH)}…` : text;
  return clipped
    .replace(/<!--/g, "&lt;!--")
    .replace(/@(?=\w)/g, "@\u200b")
    .split(/\r?\n/)
    .map((line) => `  > ${line}`.trimEnd())
    .join("\n");
}

function nitItem(nit: Nit): string {
  const pr =
    nit.prNumber === null
      ? `task ${nit.taskId}`
      : nit.prUrl === null
        ? `PR #${nit.prNumber}`
        : `[PR #${nit.prNumber}](${nit.prUrl})`;
  const where =
    nit.file === null ? "no file" : `\`${nit.file}${nit.line === null ? "" : `:${nit.line}`}\``;
  return `- [ ] ${pr} · ${where} · ${nit.kind}\n\n${quote(nit.text)}\n`;
}

/** The issue body, and the nits that fit in it (always at least one). */
export function buildNitSweepBody(nits: Nit[]): { body: string; included: Nit[] } {
  const head = [
    "Priority: low",
    "",
    "<!-- visual-expect: none -->",
    "",
    "Suggestions from approved reviews, collected by Mullion.",
    "",
    "Check each item against the current default branch before changing anything. Skip an item that no longer applies, and record it on a `Skipped:` line.",
    "",
    "## Scope",
    "",
  ].join("\n");
  const tail = "\n## Out of scope\n\nAnything not listed above.\n";
  const included: Nit[] = [];
  let items = "";
  for (const nit of nits) {
    const item = nitItem(nit);
    const length = head.length + items.length + item.length + tail.length + 1;
    if (included.length > 0 && length > MAX_BODY_LENGTH) break;
    items += `\n${item}`;
    included.push(nit);
  }
  return { body: `${head}${items}${tail}`, included };
}

/** The Conventional Commits scope most source tasks' PR titles share, or null. */
function commonScope(app: FastifyInstance, nits: Nit[]): string | null {
  const rows = app.db
    .select({ title: tasks.title, prTitle: tasks.prTitle })
    .from(tasks)
    .where(inArray(tasks.id, [...new Set(nits.map((n) => n.taskId))]))
    .all();
  const counts = new Map<string, number>();
  for (const row of rows) {
    // The issue title wins over the worker's when it parses, as for the PR.
    const match =
      CONVENTIONAL_COMMIT_TITLE_PATTERN.exec(row.title.trim()) ??
      CONVENTIONAL_COMMIT_TITLE_PATTERN.exec(row.prTitle?.trim() ?? "");
    const scope = match?.[2]?.slice(1, -1);
    if (scope) counts.set(scope, (counts.get(scope) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

async function sealBatch(
  app: FastifyInstance,
  ctx: { owner: string; repo: string; token: string },
  nits: Nit[],
  taskProjectId: number,
): Promise<void> {
  const { body, included } = buildNitSweepBody(nits);
  const scope = commonScope(app, included);
  const count = included.length;
  const issue = await createIssue(ctx.token, ctx.owner, ctx.repo, {
    title: `chore${scope ? `(${scope})` : ""}: apply ${count} collected review ${count === 1 ? "suggestion" : "suggestions"}`,
    body,
    labels: [app.config.MULLION_TASK_LABEL],
  });
  // The task row is written here, not left to the next poll: with a personal
  // token the issue's author is a trusted human, and the poll would make it
  // `ready` without a proposal.
  const proposal = {
    title: issue.title,
    body: issue.body,
    htmlUrl: issue.htmlUrl,
    status: "backlog",
    proposalState: "proposed",
  } as const;
  // One transaction: a row is never sealed without the issue's task row.
  const task = app.db.transaction((tx) => {
    tx.update(collectedNits)
      .set({ sweepIssueNumber: issue.number })
      .where(
        inArray(
          collectedNits.id,
          included.map((n) => n.id),
        ),
      )
      .run();
    return (
      tx
        .insert(tasks)
        .values({
          ...proposal,
          projectId: taskProjectId,
          issueNumber: issue.number,
          boardOrder: nextBoardOrder(app.db, "backlog"),
        })
        // A webhook may have ingested it while the create call was returning.
        .onConflictDoUpdate({
          target: [tasks.projectId, tasks.issueNumber],
          set: proposal,
          setWhere: and(isNull(tasks.sessionId), inArray(tasks.status, ["backlog", "ready"])),
        })
        .returning()
        .get()
    );
  });
  app.log.info(
    { projectId: taskProjectId, issueNumber: issue.number, nits: count },
    "[task-nit-sweep] filed a sweep issue for collected review nits",
  );
  if (!task) return;
  broadcastTaskEvent({
    taskId: task.id,
    projectId: taskProjectId,
    kind: "ingested",
    ts: Date.now(),
  });
  if (getStoredSettings(app.db).taskMaster.nitSweep.autoApprove) {
    approveProposal(app, task.id, { via: AUTO_APPROVED_NIT_SWEEP });
  }
}

/** Run from the task watcher's tick, with that tick's per-project repo and
 * token. A project absent from `githubContext` waits for a later tick. */
export async function sweepCollectedNits(
  app: FastifyInstance,
  githubContext: Map<number, { owner: string; repo: string; token: string }>,
  repoOwners: Map<string, number>,
): Promise<void> {
  if (githubContext.size === 0) return;
  const { minItems, maxAgeDays } = getStoredSettings(app.db).taskMaster.nitSweep;
  let failures = retryAfter.get(app);
  if (!failures) retryAfter.set(app, (failures = new Map()));
  for (const [projectId, ctx] of githubContext) {
    try {
      const nits = app.db
        .select()
        .from(collectedNits)
        .where(and(eq(collectedNits.projectId, projectId), isNull(collectedNits.sweepIssueNumber)))
        .orderBy(asc(collectedNits.createdAt), asc(collectedNits.id))
        .all();
      if (nits.length === 0) continue;
      const aged = Date.now() - nits[0].createdAt.getTime() >= maxAgeDays * DAY_MS;
      if (nits.length < minItems && !aged) continue;
      if (Date.now() < (failures.get(projectId) ?? 0)) continue;
      if (isGitHubRateLimited(ctx.token)) continue;
      // Projects sharing a repo: issues are imported by the owner only. Owner
      // 0 (nobody yet, an older project is unresolved) has no row to take it.
      const ownerId = repoOwners.get(repoKey(ctx));
      if (!ownerId) continue;
      await sealBatch(app, ctx, nits, ownerId);
      failures.delete(projectId);
    } catch (err) {
      failures.set(projectId, Date.now() + FAILURE_BACKOFF_MS);
      app.log.warn({ err, projectId }, "[task-nit-sweep] could not file the sweep issue");
    }
  }
}

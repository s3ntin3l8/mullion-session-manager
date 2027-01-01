// #4622 — what the orchestrator's first prompt is built from: the epic's open
// sub-issues from GitHub and the stored parts of the plan.
//
// Unlike task-issue-context.ts this fails CLOSED: an orchestrator that does not
// know the sub-issues would plan the wrong feature, or go and read the ones of
// untrusted authors itself. The thrown error releases the dispatch, which is
// retried.

import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { projects, sessions, type tasks } from "../db/schema.js";
import { modelLineChoice, tierOf, validateCliModel } from "../shared/model-tiers.js";
import { resolveGitHubToken } from "./github-integration.js";
import { githubRequest } from "./github-request.js";
import { resolveRepoRef } from "./host-git.js";
import { isIssueUrl } from "./task-feature-hold.js";
import { buildFeaturePrompt, type FeaturePromptOptions } from "./task-feature-prompt.js";
import { listTaskParts, type PlannedPart } from "./task-parts.js";
import { explicitModelError, modelCliOf } from "./task-model-resolve.js";
import { isTrustedAuthor, resolveTrustedLogins } from "./task-trust.js";

export interface EpicSubIssue {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  state: string;
  user?: { login: string } | null;
  author_association?: string;
}

/** The epic's direct sub-issues, open and closed. GitHub allows 100 per issue. */
export function readSubIssues(token: string, ref: { owner: string; repo: string }, epic: number) {
  const path = `/issues/${epic}/sub_issues?per_page=100`;
  return githubRequest<EpicSubIssue[]>(token, ref.owner, ref.repo, "GET", path);
}

/** The same for a task's epic, with the repository and token it was read with. */
export async function fetchEpicSubIssues(
  app: FastifyInstance,
  task: Pick<typeof tasks.$inferSelect, "issueNumber">,
  project: typeof projects.$inferSelect,
) {
  if (task.issueNumber === null) throw new Error("The feature build has no epic issue");
  const ref = await resolveRepoRef(app, project);
  const token = ref && (await resolveGitHubToken(app, ref));
  if (!ref || !token) throw new Error("No GitHub repository or token for the feature build");
  const subIssues = await readSubIssues(token, ref, task.issueNumber);
  return { repo: `${ref.owner}/${ref.repo}`, token, ref, subIssues };
}

/** Whether a sub-issue lives in the epic's own repository, and whether its
 * author's text may be read. */
function sourceOf(issue: EpicSubIssue, repo: string, trustedLogins: ReadonlySet<string>) {
  const local = isIssueUrl(issue.html_url, repo, issue.number);
  // An association says nothing about standing in THIS repository when the
  // sub-issue lives in another one.
  const trusted = isTrustedAuthor(
    local ? issue.author_association : undefined,
    issue.user?.login ?? null,
    trustedLogins,
  );
  return { local, trusted };
}

/** The `Model:` line of each trusted sub-issue of the epic's repository. */
async function readSubIssueModels(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
): Promise<Map<number, string>> {
  const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
  const { repo, subIssues } = await fetchEpicSubIssues(app, task, project);
  const trustedLogins = resolveTrustedLogins(app);
  const models = new Map<number, string>();
  for (const issue of subIssues) {
    const { local, trusted } = sourceOf(issue, repo, trustedLogins);
    const line = modelLineChoice(issue.body)[1];
    if (local && trusted && line) models.set(issue.number, line);
  }
  return models;
}

/**
 * The plan with each part's model as it is stored: its sub-issue's `Model:`
 * line, else the orchestrator's value. `unread` says GitHub could not be asked.
 */
export async function resolvePlanModels(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  plan: readonly PlannedPart[],
): Promise<{ ok: true; plan: PlannedPart[] } | { ok: false; unread: boolean; detail: string }> {
  let lines = new Map<number, string>();
  if (plan.some((part) => !part.dropped && part.issueNumber)) {
    try {
      lines = await readSubIssueModels(app, task);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      const detail = `The sub-issues could not be read from GitHub (${why}). Store the plan again in a moment`;
      return { ok: false, unread: true, detail };
    }
  }
  const orchestrator = app.db
    .select()
    .from(sessions)
    .where(eq(sessions.id, task.sessionId!))
    .get()!;
  const resolved: PlannedPart[] = [];
  for (const part of plan) {
    if (part.dropped) {
      resolved.push({ ...part, model: null });
      continue;
    }
    const line = lines.get(part.issueNumber ?? 0);
    const value = line ?? (part.model?.trim() || null);
    const tier = tierOf(value);
    // `explicitModelError` accepts any name for a CLI that takes none.
    const fits =
      value === null ||
      tier !== null ||
      (modelCliOf(orchestrator.command) !== null &&
        validateCliModel(value) &&
        explicitModelError(orchestrator.command, "model", value) === null);
    if (!fits) {
      const from = line ? ` (the Model: line of #${part.issueNumber})` : "";
      const why =
        modelCliOf(orchestrator.command) === null
          ? "cannot be set: your CLI has no model selection. Use max, high, medium or low"
          : "is not a model of your CLI. Use max, high, medium, low or one of its model names";
      const detail = `Part ${part.key}: "${value}"${from} ${why}`;
      return { ok: false, unread: false, detail };
    }
    resolved.push({ ...part, model: tier ?? value });
  }
  return { ok: true, plan: resolved };
}

export async function buildFeatureWorkerPrompt(
  app: FastifyInstance,
  project: typeof projects.$inferSelect,
  opts: Omit<FeaturePromptOptions, "subIssues" | "parts">,
): Promise<string> {
  const { repo, subIssues } = await fetchEpicSubIssues(app, opts.task, project);
  const trustedLogins = resolveTrustedLogins(app);
  return buildFeaturePrompt({
    ...opts,
    parts: listTaskParts(app.db, opts.task.id),
    subIssues: subIssues
      .filter((issue) => issue.state === "open")
      .map((issue) => {
        const { local, trusted } = sourceOf(issue, repo, trustedLogins);
        const otherRepo = /\/([^/]+\/[^/]+)\/issues\/\d+$/.exec(issue.html_url)?.[1] ?? "";
        return {
          ref: local ? `#${issue.number}` : `${otherRepo}#${issue.number}`,
          content: trusted ? { title: issue.title, body: issue.body ?? null } : null,
        };
      }),
  });
}

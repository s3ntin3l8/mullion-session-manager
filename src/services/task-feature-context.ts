// #4622 — what the orchestrator's first prompt is built from: the epic's open
// sub-issues from GitHub and the stored parts of the plan.
//
// Unlike task-issue-context.ts this fails CLOSED: an orchestrator that does not
// know the sub-issues would plan the wrong feature, or go and read the ones of
// untrusted authors itself. The thrown error releases the dispatch, which is
// retried.

import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import { githubRequest } from "./github-request.js";
import { resolveRepoRef } from "./host-git.js";
import { isIssueUrl } from "./task-feature-hold.js";
import { buildFeaturePrompt, type FeaturePromptOptions } from "./task-feature-prompt.js";
import { listTaskParts } from "./task-parts.js";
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
export async function fetchEpicSubIssues(
  app: FastifyInstance,
  task: Pick<typeof tasks.$inferSelect, "issueNumber">,
  project: typeof projects.$inferSelect,
) {
  if (task.issueNumber === null) throw new Error("The feature build has no epic issue");
  const ref = await resolveRepoRef(app, project);
  const token = ref && (await resolveGitHubToken(app, ref));
  if (!ref || !token) throw new Error("No GitHub repository or token for the feature build");
  const subIssues = await githubRequest<EpicSubIssue[]>(
    token,
    ref.owner,
    ref.repo,
    "GET",
    `/issues/${task.issueNumber}/sub_issues?per_page=100`,
  );
  return { repo: `${ref.owner}/${ref.repo}`, token, ref, subIssues };
}

export async function buildFeatureWorkerPrompt(
  app: FastifyInstance,
  project: typeof projects.$inferSelect,
  opts: Omit<FeaturePromptOptions, "subIssues" | "parts">,
): Promise<string> {
  const { repo, subIssues } = await fetchEpicSubIssues(app, opts.task, project);
  const trusted = resolveTrustedLogins(app);
  return buildFeaturePrompt({
    ...opts,
    parts: listTaskParts(app.db, opts.task.id),
    subIssues: subIssues
      .filter((issue) => issue.state === "open")
      .map((issue) => {
        const local = isIssueUrl(issue.html_url, repo, issue.number);
        const otherRepo = /\/([^/]+\/[^/]+)\/issues\/\d+$/.exec(issue.html_url)?.[1] ?? "";
        // An association says nothing about standing in THIS repository when
        // the sub-issue lives in another one.
        const ok = isTrustedAuthor(
          local ? issue.author_association : undefined,
          issue.user?.login ?? null,
          trusted,
        );
        return {
          ref: local ? `#${issue.number}` : `${otherRepo}#${issue.number}`,
          content: ok ? { title: issue.title, body: issue.body ?? null } : null,
        };
      }),
  });
}

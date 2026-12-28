// The one `blocked` cause GitHub gives no reason for and Mullion can clear: an
// approved workflow change whose file the base branch changed too. The squash
// merge then writes a NEW version of a `.github/workflows/` file, which needs
// the `workflows` permission the ordinary write token leaves out on purpose.
// `holdBlockedPullRequest` (task-merge-blocked.ts) calls this only after every
// other cause is ruled out.
//
// Everything is read over the GitHub API: the task's worktree is already gone.
import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { resolveWorkflowWriteToken } from "./github-integration.js";
import { githubRequest } from "./github-request.js";
import { getPullRequestByNumber, mergePullRequest } from "./github-write.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { recordMergeError } from "./task-merge-human.js";
import { startMergeCall } from "./task-merged.js";
import { allReviewCommentsRead } from "./task-review-comments-gate.js";

const WORKFLOW_DIR = ".github/workflows/";

/** Path under `.github/workflows/` -> mode and blob, at one commit. */
type WorkflowFiles = Map<string, string>;

interface Tree {
  tree: { path: string; mode: string; type: string; sha: string }[];
  truncated?: boolean;
}

/**
 * The workflow files at `commitSha`. Walks the trees by sha, so a file that is
 * absent is known from a listing that answered, never guessed from a 404. Any
 * failed or truncated read throws.
 */
async function readWorkflowFiles(
  token: string,
  { owner, repo }: GitHubRepoRef,
  commitSha: string,
): Promise<WorkflowFiles> {
  const readTree = async (sha: string, query = "") => {
    const result = await githubRequest<Tree>(
      token,
      owner,
      repo,
      "GET",
      `/git/trees/${encodeURIComponent(sha)}${query}`,
    );
    if (result.truncated) throw new Error("GitHub truncated a workflow tree listing");
    return result.tree;
  };
  let sha = commitSha;
  for (const name of [".github", "workflows"]) {
    const entry = (await readTree(sha)).find((e) => e.path === name && e.type === "tree");
    if (!entry) return new Map();
    sha = entry.sha;
  }
  return new Map(
    (await readTree(sha, "?recursive=1"))
      .filter((e) => e.type !== "tree")
      .map((e) => [`${WORKFLOW_DIR}${e.path}`, `${e.mode}:${e.sha}`]),
  );
}

/** What `headSha` changes against its merge base with `baseRef`, and the base tip. */
async function readWorkflowChange(
  token: string,
  repoRef: GitHubRepoRef,
  baseRef: string,
  headSha: string,
): Promise<{
  changed: string[];
  atHead: WorkflowFiles;
  atMergeBase: WorkflowFiles;
  baseSha: string;
}> {
  const compare = await githubRequest<{
    base_commit: { sha: string };
    merge_base_commit: { sha: string };
  }>(
    token,
    repoRef.owner,
    repoRef.repo,
    "GET",
    `/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headSha)}?per_page=1`,
  );
  const atMergeBase = await readWorkflowFiles(token, repoRef, compare.merge_base_commit.sha);
  const atHead = await readWorkflowFiles(token, repoRef, headSha);
  const changed = [...new Set([...atMergeBase.keys(), ...atHead.keys()])]
    .filter((path) => atMergeBase.get(path) !== atHead.get(path))
    .sort();
  return { changed, atHead, atMergeBase, baseSha: compare.base_commit.sha };
}

/**
 * Null when this is not the cause. Otherwise the workflow files both sides
 * changed, and whether the operator's approval covers `headSha`: it is the
 * approved commit, or the PR changes the same workflow files there with the
 * same content. A failed read throws: it is neither "unchanged" nor "approved".
 */
async function findWorkflowConflict(
  token: string,
  repoRef: GitHubRepoRef,
  args: { baseRef: string; headSha: string; approvedSha: string | null },
): Promise<{ files: string[]; approved: boolean } | null> {
  const { baseRef, headSha, approvedSha } = args;
  const head = await readWorkflowChange(token, repoRef, baseRef, headSha);
  if (head.changed.length === 0) return null;
  const atBaseTip = await readWorkflowFiles(token, repoRef, head.baseSha);
  const files = head.changed.filter((path) => head.atMergeBase.get(path) !== atBaseTip.get(path));
  if (files.length === 0) return null;
  if (approvedSha === null) return { files, approved: false };
  if (approvedSha === headSha) return { files, approved: true };
  const then = await readWorkflowChange(token, repoRef, baseRef, approvedSha);
  const approved =
    then.changed.length === head.changed.length &&
    head.changed.every(
      (path, i) => then.changed[i] === path && then.atHead.get(path) === head.atHead.get(path),
    );
  return { files, approved };
}

/**
 * Merges the PR with a one-off elevated token when the operator's approval
 * covers its head, or records why it is held.
 *
 * - `merged`: the merge call succeeded; the caller finishes the task.
 * - `held`: the cause is (or may be) recorded here; the caller records nothing.
 * - `not-applicable`: not this case, or it could not be read; the caller holds
 *   the PR with its own message.
 */
export async function settleWorkflowConflict(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  args: {
    repoRef: GitHubRepoRef;
    token: string;
    prNumber: number;
    headSha: string;
    baseRef: string;
    title: string;
    /** True when the base changed the PR's files since its checks ran. */
    staleBase: () => Promise<boolean>;
  },
): Promise<"merged" | "held" | "not-applicable"> {
  const { repoRef, token, prNumber, headSha, baseRef, title } = args;
  let conflict: Awaited<ReturnType<typeof findWorkflowConflict>>;
  try {
    conflict = await findWorkflowConflict(token, repoRef, {
      baseRef,
      headSha,
      approvedSha: task.workflowApprovedSha,
    });
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, prNumber },
      "task reconcile: failed to read the PR's workflow files",
    );
    return "not-applicable";
  }
  if (!conflict) return "not-applicable";

  const names = conflict.files.map((path) => path.slice(WORKFLOW_DIR.length)).join(", ");
  const wayOut = "Merge it on GitHub, or send it back to rebase.";
  const hold = (message: string) => {
    recordMergeError(app, task.id, message, "workflow-merge");
    return "held" as const;
  };
  if (!conflict.approved) {
    return hold(
      `${baseRef} also changed ${names}, so GitHub does not let Mullion merge this. ${wayOut}`,
    );
  }
  // The same gate the `clean` merge passes.
  if (!(await allReviewCommentsRead(app, task, project))) return "held";
  const elevated = await resolveWorkflowWriteToken(app, repoRef);
  if (!elevated.ok) {
    return hold(`${baseRef} also changed ${names}. ${elevated.detail}. ${wayOut}`);
  }
  // The ordinary token reads `blocked`; only an elevated `clean` proves that
  // no required check or review is what holds it.
  const pr = await getPullRequestByNumber(elevated.token, repoRef.owner, repoRef.repo, prNumber);
  if (pr.merged || pr.state !== "open" || pr.mergeableState !== "clean" || pr.headSha !== headSha) {
    return "not-applicable";
  }
  if (await args.staleBase()) return "held";
  if (!startMergeCall(app, task)) return "held";
  await mergePullRequest(elevated.token, repoRef.owner, repoRef.repo, prNumber, {
    sha: headSha,
    commitTitle: title,
  });
  return "merged";
}

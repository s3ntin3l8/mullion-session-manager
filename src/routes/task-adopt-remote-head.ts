import type { FastifyInstance } from "fastify";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import { getProjectById, getTaskById, getTaskRowById, updateTask } from "../services/task-store.js";
import { resolveGitHubToken } from "../services/github-integration.js";
import { getPullRequestByNumber } from "../services/github-write.js";
import { adoptHostRemoteHead, fetchHostBranch, resolveRepoRef } from "../services/host-git.js";
import { resolveTaskWorkerHost } from "../services/session-live-info.js";
import { clearUnpushedHoldState, isUnpushedHoldSyncError } from "../services/task-unpushed-hold.js";
import { hasReviewHandle } from "../services/task-review-handle.js";
import type { HeadDivergenceInfo } from "../shared/types.js";

function localOnlyRefusal(info: HeadDivergenceInfo): string {
  const listed = info.localOnlyCommits.length;
  const base = info.baseCommits;
  const fromBase = base ? `${base.count} commit(s) from ${base.branch}` : null;
  const what =
    listed === 0 && fromBase
      ? fromBase
      : `${listed} local commit(s)${fromBase ? ` and ${fromBase}` : ""}`;
  return `Refused to adopt: ${what} have no patch-equivalent on the remote head`;
}

// "Adopt remote head": resets a diverged task worktree to the PR's current head
// ONLY after re-verifying on the owning host that the worktree is clean, HEAD
// is on the task branch, no git operation is in progress, and every local
// commit is patch-equivalent to a commit on the PR head (`adoptRemoteHead`).
export async function taskAdoptRemoteHeadRoute(app: FastifyInstance) {
  app.post<{ Params: { id: string } }>(
    "/api/tasks/:id/adopt-remote-head",
    async (request, reply) => {
      if (!resolveTaskMasterConfig(app).enabled) {
        return reply.forbidden(
          "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
        );
      }
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const existing = getTaskRowById(app, taskId);
      if (!existing) return reply.notFound();
      if (existing.status !== "reviewing") {
        return reply.conflict(`Cannot adopt remote head for a task in status "${existing.status}"`);
      }
      if (existing.prNumber === null) {
        return reply.conflict("Task has no linked pull request");
      }
      if (!existing.worktreePath || !existing.branchName) {
        return reply.conflict("Task has no worktree or branch to reset");
      }
      if (hasReviewHandle(existing)) {
        return reply.conflict(
          "Cannot adopt remote head while a review is attached to the current head",
        );
      }
      const project = getProjectById(app, existing.projectId);
      if (!project) return reply.notFound("Project not found");

      const repoRef = await resolveRepoRef(app, project);
      const token = repoRef ? await resolveGitHubToken(app, repoRef, "read") : null;
      if (!repoRef || !token) {
        return reply.badGateway("No GitHub access to read the pull request head");
      }
      let prHeadSha: string;
      let baseRef: string;
      try {
        ({ headSha: prHeadSha, baseRef } = await getPullRequestByNumber(
          token,
          repoRef.owner,
          repoRef.repo,
          existing.prNumber,
        ));
      } catch (err) {
        app.log.warn(
          { err, taskId, prNumber: existing.prNumber },
          "adopt remote head: could not read PR head from GitHub",
        );
        return reply.badGateway("Could not read the pull request head from GitHub");
      }

      const hostId = resolveTaskWorkerHost(app, existing);
      // Fetch the PR branch on the owning host before inspecting/adopting so an
      // externally rebased commit that was never fetched is in the object store.
      // A failed mint (a rate limit) leaves the fetch without a token, so it
      // fails below with the same 502 as any other fetch failure.
      const gitToken = await resolveGitHubToken(app, repoRef, "git-read").catch((err) => {
        app.log.warn({ err, taskId }, "adopt remote head: no git token");
        return null;
      });
      const fetched = await fetchHostBranch(
        app,
        hostId,
        existing.worktreePath,
        existing.branchName,
        gitToken ?? undefined,
      );
      if (!fetched.ok) {
        return reply.badGateway(
          fetched.reason === "unsupported"
            ? "The task's host agent does not support fetching the remote branch yet"
            : "Could not reach the task's host to fetch the remote head",
        );
      }
      if (!fetched.value.success) {
        app.log.warn(
          { taskId, branch: existing.branchName, error: fetched.value.error },
          "adopt remote head: git fetch failed",
        );
        return reply.badGateway(
          fetched.value.error ?? "Could not fetch the remote pull request branch",
        );
      }

      const result = await adoptHostRemoteHead(
        app,
        hostId,
        existing.worktreePath,
        existing.branchName,
        prHeadSha,
        baseRef,
      );
      if (!result.ok) {
        return reply.badGateway(
          result.reason === "unsupported"
            ? "The task's host agent does not support adopting a remote head yet"
            : "Could not reach the task's host to adopt the remote head",
        );
      }

      if (result.value.outcome === "refused") {
        const { reason, info } = result.value;
        updateTask(app, taskId, {
          headDivergence: info.unknown ? existing.headDivergence : JSON.stringify(info),
          ...(existing.needsHumanReason === null ? { needsHumanReason: "head-diverged" } : {}),
        });
        const message =
          reason === "dirty"
            ? "Worktree has uncommitted changes — commit or discard them before adopting the remote head"
            : reason === "detached-or-busy"
              ? "Worktree HEAD is detached, on another branch, or a git operation is in progress"
              : reason === "local-only-commits"
                ? localOnlyRefusal(info)
                : "Could not verify that every local commit is present on the remote head";
        return reply.code(409).send({
          statusCode: 409,
          error: "Conflict",
          reason,
          message,
          info,
        });
      }

      if (result.value.outcome === "failed") {
        app.log.warn(
          { taskId, prHeadSha, error: result.value.error },
          "adopt remote head: git reset failed",
        );
        return reply.badGateway(result.value.error);
      }

      clearUnpushedHoldState(taskId);
      updateTask(app, taskId, {
        headDivergence: null,
        reviewSpawnClaimedAt: null,
        ...(existing.needsHumanReason === "head-diverged" ? { needsHumanReason: null } : {}),
        ...(isUnpushedHoldSyncError(existing.githubSyncError) ? { githubSyncError: null } : {}),
      });
      app.log.info(
        { taskId, prHeadSha, outcome: result.value.outcome },
        "adopt remote head: worktree reset to PR head; review re-armed",
      );
      return getTaskById(app, taskId);
    },
  );
}

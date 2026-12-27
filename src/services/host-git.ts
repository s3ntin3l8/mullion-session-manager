// #484 — host-aware counterparts of git-status.ts/git-refs.ts/git-push.ts's
// local-only shell-outs, for the handful of Task Master callers
// (task-promote.ts, task-claim.ts) that hold only a `(hostId, path)` pair
// (and, for a push, a GitHub token) rather than a session id — the shape
// SessionBackend's cwd-scoped, credential-free interface isn't built for.
// Deliberately NOT added to SessionBackend: every existing method there is
// credential-free, and threading a GitHub token through it would be the
// wrong shape for the one caller (pushHostBranch) that needs one.
//
// Modeled on resolveRepoRef (originally github-webhook.ts, moved into this
// module below as part of routes/projects.ts's GitHub-route dedup) — same
// `(app, {cwd, hostId})`-shaped local/remote dispatch, same reason it lives
// here rather than in git-status.ts/git-refs.ts/git-push.ts themselves:
// those modules deliberately have no FastifyInstance import.
import type { GitIdentity } from "./git-env.js";
import type { FastifyInstance } from "fastify";
import { getGitStatus, isGitRepo, type GitStatus } from "./git-status.js";
import { listBranches, resolveDefaultBaseRefWithFetch, resolveCommitSha } from "./git-refs.js";
import type { GitBranchInfo } from "../shared/types.js";
import { pushBranch } from "./git-push.js";
import { reattachTaskBranch, type ReattachResult } from "./git-reattach-task-branch.js";
import {
  checkTaskWorktree,
  repairTaskWorktree,
  type TaskWorktreeRepair,
  type TaskWorktreeRepairRequest,
  type TaskWorktreeState,
} from "./git-task-worktree.js";
import { invalidateRemoteWorktreeCache } from "./remote-worktree-cache.js";
import type { PushResult, ComparedPush } from "./git-push.js";
import { rebaseRemoteBranch, type RebaseRemoteBranchResult } from "./git-branch-ops.js";
import type { BranchHeadComparison } from "./git-diff.js";
import type { BranchChanges, BranchChangesQuery } from "./git-branch-changes.js";
import {
  adoptRemoteHead,
  inspectHeadDivergence,
  type AdoptRemoteHeadResult,
  type HeadDivergenceInfo,
} from "./git-adopt-remote.js";
import type { WorktreeTipState } from "./worktree-tip-state.js";
import { readCommitContainment, type CommitContainment } from "./git-containment.js";
import { parseGitRemote, parseRemoteUrl, type GitHubRepoRef } from "./git-remote.js";
import { cloneCheckout, type CloneResult } from "./git-clone.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getFileDiff } from "./git-diff.js";
import { runGitFetchBranch } from "./git-fetch.js";
import type { CommitDetail, CommitLogEntry } from "./git-log.js";
import {
  clearStalePreviewWorktree,
  commitWipChanges,
  ensureLocalBranch,
  fetchForkPreviewBranch,
  resyncStaleWorktree,
  type ClearStalePreviewWorktreeResult,
  type CommitWipChangesResult,
  type FetchForkPreviewBranchResult,
  type ResyncStaleWorktreeResult,
} from "./git-worktree.js";
import { retireSetupWorktree, type RetireSetupWorktreeResult } from "./git-setup-worktree.js";
import { allocatePreviewPort } from "./preview-port.js";
import { resolveProjectDock } from "./project-config.js";
import type { DockControl } from "../shared/types.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { gateOperation, unsupportedOperation } from "./host-agents.js";
import {
  getRemoteHostClient,
  HostRequestError,
  HostUnreachableError,
} from "./remote-host-client.js";
import { isHostBusyError, isOutcomeUnknown, unknownOutcomeDetail } from "./remote-host-errors.js";

export type HostGitResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      /** The agent responded but doesn't recognize this route yet (an old
       * agent build predating #484's proxy routes) — a version-skew gap,
       * not a connectivity problem. */
      reason: "unsupported";
      /** Points at the per-host Update action (issue #2569). */
      updateHint: string;
      /** Names the host and what it lacks, ending with the hint. */
      detail: string;
    }
  | {
      ok: false;
      /** The host is busy (outbound channel concurrency cap reached).
       * Distinct from unreachable so callers treat it as retryable rather
       * than marking the host down. */
      reason: "busy";
      detail: string;
      retryable: true;
    }
  | {
      ok: false;
      /** Issue #2621 — a mutation over the outbound channel whose connection was
       * lost mid-request; whether the operation ran on the host is unknown. */
      reason: "outcome-unknown";
      detail: string;
      status?: number;
    }
  | {
      ok: false;
      /** The host couldn't be reached at all (network failure, timeout, SSRF
       * guard). */
      reason: "unreachable";
      detail: string;
      /** Set when the agent answered with a non-404 4xx (it is up, but
       * rejected the request) — lets a caller tell that from a transport
       * failure without parsing `detail`. */
      status?: number;
    };

/** Runs `fn` against the remote client for `hostId`, mapping its two error
 * types onto HostGitResult's discriminated failure shape — every one of the
 * three exported functions below shares this exact dispatch.
 *
 * Independent review, PR #590 — `HostRequestError` is raised for ANY 4xx
 * `request()` gets back (a genuine `resolveWithinRoots` 400, a schema
 * validation 400, a 401 surviving the one credential-refresh retry — not
 * just a 404 from a route an old agent build doesn't have), so only a
 * `statusCode === 404` is actually the "this host's agent build predates
 * #484's proxy routes" version-skew signal `"unsupported"` claims to be.
 * Any other 4xx is a real request-level failure this host CAN service in
 * principle, so it's treated the same as `"unreachable"` — not the durable-
 * sounding "unsupported, update your agent build" a caller like
 * task-promote.ts would otherwise surface for what might be a `cwd`
 * misconfiguration, and not silently conflated with a genuine transport
 * failure either (the original `err.message` carries the real reason).
 *
 * `getRemoteHostClient(app, hostId)` itself (called inside the try, not
 * before it) can throw a plain `Error` synchronously — a project row
 * pointing at a `hostId` with no matching `hosts` row, or one with a null
 * `baseUrl` (defense in depth: `DELETE /api/hosts/:id` without `cascade`
 * 409s on a referencing project, so this shouldn't occur via normal use,
 * but nothing enforces it at the DB layer). Independent review, PR #590 —
 * this module's every caller (task-promote.ts's preparePromotion/
 * resolveBaseBranch/pushForPromotion) has no try/catch of its own around
 * these calls, unlike task-claim.ts's dispatchClaimedTask/dispatchQueuedRetry, which each wrap
 * an equivalent `resolveBackend`-can-throw-synchronously risk in their own
 * outer try/catch specifically for this. Rather than require every current
 * and future caller of this module to duplicate that defense, any
 * non-Host*Error thrown here is treated the same as a genuine
 * `HostUnreachableError` — this host cannot be reached in any sense that
 * matters to the caller — instead of propagating as an uncaught throw that
 * would otherwise surface as a raw 500, contradicting this module's own
 * "never a 500" contract. */
// Exported (unlike the rest of this module's internals) so host-files.ts's
// readHostFiles/writeHostFiles — a sibling dispatcher for a distinct concern
// (arbitrary file content, not git plumbing) that still needs the exact
// same HostGitResult error-mapping — can reuse it rather than duplicating
// it. See host-files.ts's own header comment for why that primitive lives
// in its own file instead of being added directly below.
export async function viaRemote<T>(
  app: FastifyInstance,
  hostId: string,
  fn: (client: ReturnType<typeof getRemoteHostClient>) => Promise<T>,
  // The negotiated operation `fn` calls (issue #2569): checked before the
  // request, and what a 404 is reported as lacking.
  op: string,
): Promise<HostGitResult<T>> {
  const gate = await gateOperation(app, hostId, op);
  if (!gate.ok) {
    if (gate.code === "unreachable") {
      return { ok: false, reason: "unreachable", detail: gate.message };
    }
    return { ok: false, reason: "unsupported", updateHint: gate.updateHint, detail: gate.message };
  }
  try {
    const value = await fn(getRemoteHostClient(app, hostId));
    return { ok: true, value };
  } catch (err) {
    if (isHostBusyError(err)) {
      return { ok: false, reason: "busy", detail: err.message, retryable: true };
    }
    if (err instanceof HostRequestError) {
      if (err.statusCode === 404) {
        const refusal = unsupportedOperation(hostId, op);
        return {
          ok: false,
          reason: "unsupported",
          updateHint: refusal.updateHint,
          detail: refusal.message,
        };
      }
      return { ok: false, reason: "unreachable", detail: err.message, status: err.statusCode };
    }
    if (isOutcomeUnknown(err)) {
      return {
        ok: false,
        reason: "outcome-unknown",
        detail: unknownOutcomeDetail(err) ?? (err instanceof Error ? err.message : String(err)),
      };
    }
    const detail =
      err instanceof HostUnreachableError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    return { ok: false, reason: "unreachable", detail };
  }
}

/** `viaRemote` for the git route family: gated on the host's negotiated `git` support. */
function viaGit<T>(
  app: FastifyInstance,
  hostId: string,
  fn: (client: ReturnType<typeof getRemoteHostClient>) => Promise<T>,
): Promise<HostGitResult<T>> {
  return viaRemote(app, hostId, fn, "git");
}

/**
 * The branch `cwd` is on, on a remote host (issue #2007) — the preview
 * route's counterpart to its local `.git/HEAD` read. A detached HEAD comes
 * back as the agent reports it; the caller treats failure as "no branch".
 */
export function resolveHostGitBranch(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
): Promise<HostGitResult<string | null>> {
  return viaGit(app, hostId, async (client) => {
    const branch = await client.git.branch(cwd);
    // The agent's /internal/git-branch allows a detached HEAD, reported as a
    // 7-char SHA; that is not a branch (the local read passes allowDetached:
    // false for the same reason).
    return branch !== null && /^[0-9a-f]{7}$/.test(branch) ? null : branch;
  });
}

/**
 * `{ isRepo, status }` for `cwd` on whichever host owns it — always a
 * `forceFresh` read (never the cached one), since every current caller
 * (task-promote.ts's dirty-tree gate) needs the same "don't serve a stale
 * clean" guarantee `getGitStatus`'s own `forceFresh` doc comment describes.
 * Local calls never fail (`getGitStatus` never throws), so this only ever
 * returns `ok: false` for a remote host.
 */
export async function resolveHostGitStatus(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
): Promise<HostGitResult<{ isRepo: boolean; status: GitStatus | null }>> {
  if (hostId === LOCAL_HOST_ID) {
    if (!isGitRepo(cwd)) return { ok: true, value: { isRepo: false, status: null } };
    const status = await getGitStatus(cwd, { forceFresh: true });
    return { ok: true, value: { isRepo: true, status } };
  }
  return viaGit(app, hostId, (client) => client.git.status(cwd, { fresh: true }));
}

/**
 * The branches of the repository at `cwd`, with upstream / ahead / gone /
 * merged detail, on whichever host owns it — `listBranches` locally,
 * `/internal/git-branches?detail=1` remotely. An empty list for a path that is
 * not a repository. Used to tell whether a session's branch is pushed or
 * merged before its worktree is reclaimed (issue #1964). Local calls never
 * fail; only a remote host returns `ok: false`.
 */
export async function resolveHostBranches(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
): Promise<HostGitResult<GitBranchInfo[]>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: (await listBranches(cwd, { detail: true })) ?? [] };
  }
  return viaGit(app, hostId, async (client) => {
    const result = await client.git.branches(cwd, true);
    return result?.branches ?? [];
  });
}

/**
 * `{ baseRef, sha, fetched }` for `cwd` on whichever host owns it — wraps
 * `resolveDefaultBaseRef` + `resolveCommitSha` locally, `/internal/git-base-ref`
 * remotely. Never fails locally (both wrapped functions have their own
 * never-throws, worst-case-"HEAD"/null contract); only ever returns
 * `ok: false` for a remote host.
 */
export async function resolveHostBaseRef(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
): Promise<
  HostGitResult<{ baseRef: string; sha: string | null; fetched?: boolean; fetchError?: string }>
> {
  if (hostId === LOCAL_HOST_ID) {
    const { ref: baseRef, fetched, fetchError } = await resolveDefaultBaseRefWithFetch(cwd);
    const sha = await resolveCommitSha(cwd, baseRef);
    return { ok: true, value: { baseRef, sha, fetched, ...(fetchError ? { fetchError } : {}) } };
  }
  return viaGit(app, hostId, (client) => client.git.baseRef(cwd));
}

export function compareHostBranchToCommit(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
  sha: string,
): Promise<HostGitResult<BranchHeadComparison>> {
  return viaGit(app, hostId, (client) => client.git.compareBranchToCommit(cwd, branch, sha));
}

/**
 * The files a task branch changed, read on a REMOTE host (#4317) for the
 * file-overlap hold. An agent that predates the route is `unsupported`.
 */
export function resolveHostBranchChanges(
  app: FastifyInstance,
  hostId: string,
  query: BranchChangesQuery,
): Promise<HostGitResult<{ changes: BranchChanges | null }>> {
  return viaGit(app, hostId, (client) => client.git.changedFiles(query));
}

/**
 * HEAD, `branch`'s tip, a stopped rebase/merge and the files changed against
 * the agent's own default base (no fetch) for a worktree on a REMOTE host
 * (issue #2135), via `/internal/git-worktree/tip-state`. Remote hosts only:
 * `branchHasNothingToMerge` keeps the local rule inline, so there is a single
 * local reading to maintain. An agent that predates the route is
 * `unsupported`, distinct from `unreachable`.
 */
export function resolveHostWorktreeTipState(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
): Promise<HostGitResult<WorktreeTipState>> {
  return viaGit(app, hostId, (client) => client.git.worktreeTipState(cwd, branch));
}

/**
 * Whether `sha` is already on the default branch of the clone at `cwd`, after a
 * fetch — `readCommitContainment` locally, `/internal/git-contained` remotely.
 */
export async function resolveHostCommitContainment(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  sha: string,
): Promise<HostGitResult<CommitContainment>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await readCommitContainment(cwd, sha) };
  }
  return viaGit(app, hostId, (client) => client.git.commitContainment(cwd, sha));
}

/**
 * Puts the task worktree at `cwd` back on `branch` — `reattachTaskBranch`
 * locally, `/internal/git-reattach-task-branch` remotely (an older agent is
 * `unsupported`).
 */
export async function reattachHostTaskBranch(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
): Promise<HostGitResult<ReattachResult>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await reattachTaskBranch(cwd, branch) };
  }
  return viaGit(app, hostId, (client) => client.git.reattachTaskBranch(cwd, branch));
}

/** Is `worktreePath` still the task's worktree (#4379)? An older agent is
 * `unsupported`. */
export async function checkHostTaskWorktree(
  app: FastifyInstance,
  hostId: string,
  worktreePath: string,
  projectCwd?: string,
): Promise<HostGitResult<TaskWorktreeState>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await checkTaskWorktree(worktreePath, projectCwd) };
  }
  return viaGit(app, hostId, (client) => client.git.checkTaskWorktree(worktreePath, projectCwd));
}

/** Repairs a broken task worktree on the host that holds it. */
export async function repairHostTaskWorktree(
  app: FastifyInstance,
  hostId: string,
  body: TaskWorktreeRepairRequest,
): Promise<HostGitResult<TaskWorktreeRepair>> {
  if (hostId === LOCAL_HOST_ID) {
    const { cwd, worktreePath, branchName, ...opts } = body;
    return { ok: true, value: await repairTaskWorktree(cwd, worktreePath, branchName, opts) };
  }
  try {
    return await viaGit(app, hostId, (client) => client.git.repairTaskWorktree(body));
  } finally {
    invalidateRemoteWorktreeCache(app, hostId);
  }
}

/**
 * Pushes `branch` from `cwd` to `origin`, on whichever host owns `cwd` —
 * `pushBranch` locally, `/internal/git-push` remotely. `cwd` must be the
 * task's worktree path (task-promote.ts's only caller already passes
 * `task.worktreePath`), never the bare project root. The token crosses the
 * wire exactly once for a remote host, over the same signed, IP-pinned
 * channel every other internal proxy call already uses — see
 * RemoteHostClient.git.pushBranch's own comment on why it's never logged.
 */
export async function pushHostBranch(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
  token: string,
  compared?: ComparedPush,
): Promise<HostGitResult<PushResult>> {
  if (hostId === LOCAL_HOST_ID) {
    const value = await pushBranch(cwd, branch, token, ...(compared ? [compared] : []));
    return { ok: true, value };
  }
  return viaGit(app, hostId, (client) =>
    client.git.pushBranch(cwd, branch, token, ...(compared ? [compared] : [])),
  );
}

/**
 * Rebases `origin/<branch>` onto `origin/<onto>` inside a temporary detached
 * worktree on `hostId` without touching any existing checkout of `<branch>`.
 */
export async function rebaseRemoteHostBranch(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
  onto: string,
): Promise<HostGitResult<RebaseRemoteBranchResult>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await rebaseRemoteBranch(cwd, branch, onto) };
  }
  return viaGit(app, hostId, (client) => client.git.rebaseRemote(cwd, branch, onto));
}

/**
 * Clones `url` into `<first PROJECTS_ROOTS entry>/<name>` on `hostId` —
 * `cloneCheckout` locally, `/internal/git-clone` remotely (a 404 `unsupported`
 * means the agent predates the endpoint). For a github.com URL the primary
 * resolves a read token (public repos clone without one) and sends it in the
 * body, the same signed channel as `pushHostBranch`; it is never written to
 * the clone's `.git/config`.
 */
export async function cloneHostCheckout(
  app: FastifyInstance,
  hostId: string,
  opts: { url: string; name: string },
): Promise<HostGitResult<CloneResult>> {
  const repo = parseRemoteUrl(opts.url);
  let token: string | undefined;
  if (repo) {
    try {
      token = (await resolveGitHubToken(app, repo, "git-read")) ?? undefined;
    } catch {
      token = undefined;
    }
  }
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await cloneCheckout(app, { ...opts, token }) };
  }
  return viaGit(app, hostId, (client) => client.git.clone(opts.url, opts.name, token));
}

/**
 * Best-effort unified diff for a single file against HEAD, on whichever
 * host owns `cwd` — `getFileDiff` locally, the ALREADY-EXISTING
 * `/internal/git-file-diff` route (issue #262, via
 * `client.git.fileDiff`) remotely. Unlike this module's other
 * dispatchers, the remote route/client pair here predates issue #895 — this
 * just adds the missing `host-git.ts`-shaped wrapper so
 * routes/project-setup.ts's scaffold preview can get a per-file diff
 * without reaching into `RemoteHostClient` directly, the same as every
 * other caller in this file. `value: null` means "no diff" (matches HEAD,
 * not a repo, or the git call failed) — never itself a `HostGitResult`
 * failure; `ok: false` is reserved for "couldn't ask this host at all".
 */
export async function resolveHostFileDiff(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  filePath: string,
): Promise<HostGitResult<string | null>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await getFileDiff(cwd, filePath) };
  }
  return viaGit(app, hostId, async (client) => {
    const { patch } = await client.git.fileDiff(cwd, filePath);
    return patch;
  });
}

/**
 * Salvages uncommitted work in `cwd` into a single commit, on whichever
 * host owns it — `commitWipChanges` locally, a new `/internal/git-commit-wip`
 * route remotely (issue #895: routes/project-setup.ts's `/setup/apply` is
 * the first caller that needs this off the local filesystem — see that
 * route's own comment on why `commitWipChanges` alone was silently wrong
 * for a remote-hosted project's scaffold branch before this existed).
 *
 * Also the WIP-salvage entry point for task-reconciler.ts's
 * `failReviewingGate` (issue #1100) — that caller runs this FIRST, before
 * its own status CAS, and treats it as the capability probe too: `ok: true`
 * (whether or not anything was actually dirty — a clean tree just returns
 * `{ committed: false }`) means the host can service the salvage, so the
 * caller proceeds with failing the task; `ok: false` (`"unsupported"` — an
 * agent build predating this route — or `"unreachable"`) means it can't
 * find out either way, so it fails open instead of stranding the task with
 * a dirty worktree and no salvage commit.
 */
export async function commitHostWipChanges(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  message?: string,
  identity?: GitIdentity,
  unsigned?: boolean,
): Promise<HostGitResult<CommitWipChangesResult>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await commitWipChanges(cwd, message, identity, unsigned) };
  }
  return viaGit(app, hostId, (client) =>
    client.git.commitWipChanges(cwd, message, identity, unsigned),
  );
}

/**
 * Whether the setup worktree may be replaced, keeping an unpushed branch under
 * a new name — `retireSetupWorktree` locally,
 * `/internal/git-setup-worktree/retire` remotely (an older agent is
 * `unsupported`).
 */
export async function retireHostSetupWorktree(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  worktreePath: string,
  branch: string,
  keep: boolean,
): Promise<HostGitResult<RetireSetupWorktreeResult>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await retireSetupWorktree(cwd, worktreePath, branch, keep) };
  }
  return viaRemote(
    app,
    hostId,
    (client) => client.git.retireSetupWorktree(cwd, worktreePath, branch, keep),
    "setup-retire",
  );
}

/**
 * Resyncs a task worktree left stale by an outside rebase (`git reset --hard
 * HEAD`), on whichever host owns it — `resyncStaleWorktree` locally, the
 * agent's `/internal/git-resync-stale` remotely. The check and the reset run
 * together on the owning host, and only when the state provably equals an
 * earlier tip of `branch` (see `resyncStaleWorktree`). Only task-promote.ts's
 * dirty-tree path calls this.
 */
export async function resyncHostStaleWorktree(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
): Promise<HostGitResult<ResyncStaleWorktreeResult>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await resyncStaleWorktree(cwd, branch) };
  }
  return viaGit(app, hostId, (client) => client.git.resyncStaleWorktree(cwd, branch));
}

/**
 * Inspect whether a diverged task worktree can safely adopt `prHeadSha`
 * (clean tree, HEAD on `branch`, no operation in progress, and every local
 * commit patch-equivalent to one on `prHeadSha`).
 */
export async function inspectHostHeadDivergence(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
  prHeadSha: string,
  baseRef?: string,
): Promise<HostGitResult<HeadDivergenceInfo>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await inspectHeadDivergence(cwd, branch, prHeadSha, baseRef) };
  }
  return viaGit(app, hostId, (client) =>
    client.git.inspectHeadDivergence(cwd, branch, prHeadSha, baseRef),
  );
}

/**
 * Fetch a single branch from `origin` into `refs/remotes/origin/<branch>` on
 * whichever host owns `cwd` (force-updating so an externally rebased PR head
 * lands in the worktree's object store before patch-identity inspection).
 */
export async function fetchHostBranch(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
  token?: string,
): Promise<
  HostGitResult<{ success: boolean; error?: string; skipped?: boolean; timedOut?: boolean }>
> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await runGitFetchBranch(cwd, branch, token) };
  }
  return viaGit(app, hostId, (client) => client.git.fetchBranch(cwd, branch, token));
}

/**
 * Safely resets a task worktree to `prHeadSha` on whichever host owns it,
 * re-verifying patch equivalence and cleanliness right before resetting.
 */
export async function adoptHostRemoteHead(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
  prHeadSha: string,
  baseRef?: string,
): Promise<HostGitResult<AdoptRemoteHeadResult>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await adoptRemoteHead(cwd, branch, prHeadSha, baseRef) };
  }
  return viaGit(app, hostId, (client) =>
    client.git.adoptRemoteHead(cwd, branch, prHeadSha, baseRef),
  );
}

/**
 * Whether a failed host step was the agent ANSWERING with a rejection — a 4xx
 * other than a missing route (that one is `"unsupported"`), e.g. a cwd outside
 * its PROJECTS_ROOTS: not retryable, and not an unreachable host. The one
 * place callers that surface HostGitResult failures classify it (#3428).
 */
export function isHostRejection(result: HostGitResult<unknown>): boolean {
  return (
    !result.ok &&
    result.reason === "unreachable" &&
    result.status !== undefined &&
    result.status >= 400 &&
    result.status < 500
  );
}

/**
 * Issue #3428 — the project's configured dock controls (`.crs/dock.json` +
 * the global default) read from its checkout on whichever host owns it, with
 * HostGitResult's failure taxonomy, so an agent that answered but rejected
 * the read stays distinguishable from one that is down
 * (`configuredControls` and branch previews both read through it).
 */
export async function resolveHostDockControls(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
): Promise<HostGitResult<DockControl[]>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: resolveProjectDock(cwd, app.config.CRS_CONFIG_DIR) };
  }
  return viaRemote(app, hostId, (client) => client.config.dock(cwd), "dock");
}

/**
 * Issue #3428 — makes `refs/heads/<branch>` exist in `cwd` on whichever host
 * owns it, for a branch preview (`ensureLocalBranch` locally, the agent's
 * `/internal/git-ensure-branch` remotely). `value: false` is the git-level
 * "no such branch here or on origin"; `ok: false` is "could not ask".
 */
export async function ensureHostBranch(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
  opts: { fastForward?: boolean } = {},
): Promise<HostGitResult<boolean>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await ensureLocalBranch(cwd, branch, opts) };
  }
  return viaGit(app, hostId, (client) => client.git.ensureBranch(cwd, branch, opts));
}

export async function fetchHostForkPreviewBranch(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  prNumber: number,
): Promise<HostGitResult<FetchForkPreviewBranchResult>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await fetchForkPreviewBranch(cwd, prNumber) };
  }
  return viaGit(app, hostId, (client) => client.git.fetchForkPreviewBranch(cwd, prNumber));
}

/**
 * Issue #3428 — clears a branch preview's leftover dock-preview worktree on
 * whichever host owns the checkout (`clearStalePreviewWorktree` locally, the
 * agent's `/internal/worktree-clear-stale` remotely, which re-runs the path
 * guard there). The caller decides first that no live session occupies it.
 */
export async function clearHostStalePreviewWorktree(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  worktreePath: string,
): Promise<HostGitResult<ClearStalePreviewWorktreeResult>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: await clearStalePreviewWorktree(cwd, worktreePath) };
  }
  return viaRemote(
    app,
    hostId,
    (client) => client.git.clearStalePreviewWorktree(cwd, worktreePath),
    "git-worktrees",
  );
}

/**
 * Issue #3428 — a free loopback port for a branch preview's dev server on the
 * host it runs on, outside `taken` (the primary's inventory for that host).
 * `value: null`: the host found no free port.
 */
export async function allocateHostPreviewPort(
  app: FastifyInstance,
  hostId: string,
  taken: ReadonlySet<number>,
): Promise<HostGitResult<number | null>> {
  if (hostId === LOCAL_HOST_ID) {
    try {
      return { ok: true, value: await allocatePreviewPort(taken) };
    } catch {
      return { ok: true, value: null };
    }
  }
  return viaRemote(app, hostId, (client) => client.config.allocatePreviewPort(taken), "previews");
}

/**
 * The GitHub `owner/repo` a project's `cwd` resolves to, on whichever host
 * owns it — `parseGitRemote(cwd)` locally (uncaught: a throwing
 * `parseGitRemote` is a real bug, not a "host unreachable" condition, so it
 * propagates same as every other local branch in this module), the agent's
 * `git.githubRepo(cwd)` remotely via the shared `viaRemote` dispatch.
 * `value: null` means "no github.com remote configured", not an error —
 * `ok: false` is reserved for "couldn't determine this at all" (host
 * unreachable / doesn't support the route yet).
 *
 * Moved here from github-webhook.ts (originally #484, relocated as part of
 * routes/projects.ts's GitHub-route dedup) — most of its callers
 * (task-promote.ts, task-github-sync.ts, task-watcher.ts,
 * webhook-reconciler.ts via registerProjectWebhook, routes/webhooks.ts)
 * aren't webhook-specific; this module is where the rest of the
 * host-aware git dispatch already lives.
 */
export async function resolveRepoRefResult(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
): Promise<HostGitResult<GitHubRepoRef | null>> {
  if (project.hostId === LOCAL_HOST_ID) {
    return { ok: true, value: parseGitRemote(project.cwd) };
  }
  return viaGit(app, project.hostId, (client) => client.git.githubRepo(project.cwd));
}

/**
 * `resolveRepoRefResult`, collapsed to `GitHubRepoRef | null` — the shape
 * every existing caller (webhook registration/sync, Task Master's
 * promote/sync/watcher paths) wants: none of them need to distinguish
 * "host unreachable" from "no GitHub remote configured", they just want to
 * skip/no-op either way. Only routes/projects.ts's GitHub routes need that
 * distinction (503 vs. 204) — they call `resolveRepoRefResult` directly.
 */
export async function resolveRepoRef(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
): Promise<GitHubRepoRef | null> {
  const result = await resolveRepoRefResult(app, project);
  return result.ok ? result.value : null;
}

/** What a remote history read hands back: the value, or `forbidden` when the
 * agent refused the requested worktree (it isn't one of the project's). */
export type HostHistoryValue<T> = { forbidden: false; value: T } | { forbidden: true };

/**
 * Remote counterparts of git-log.ts's three readers (issue #1969), for a
 * project whose clone lives on another host. Callers dispatch local reads
 * themselves — the route has already validated the worktree against
 * `listWorktrees` there — so these are remote-only: the agent re-validates
 * `worktree` against its own `git worktree list`.
 */
export function resolveHostGitLog(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  opts: { worktree?: string; skip: number; limit: number; scope: "all" | "head" },
): Promise<HostGitResult<HostHistoryValue<CommitLogEntry[] | null>>> {
  return viaGit(app, hostId, async (client) => {
    const r = await client.git.log(cwd, opts);
    return r.forbidden ? { forbidden: true } : { forbidden: false, value: r.commits };
  });
}

export function resolveHostGitCommit(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  sha: string,
  worktree?: string,
): Promise<HostGitResult<HostHistoryValue<CommitDetail | null>>> {
  return viaGit(app, hostId, async (client) => {
    const r = await client.git.commit(cwd, sha, worktree);
    return r.forbidden ? { forbidden: true } : { forbidden: false, value: r.detail };
  });
}

export function resolveHostGitCommitFile(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  sha: string,
  filePath: string,
  worktree?: string,
): Promise<HostGitResult<HostHistoryValue<string | null>>> {
  return viaGit(app, hostId, async (client) => {
    const r = await client.git.commitFile(cwd, sha, filePath, worktree);
    return r.forbidden ? { forbidden: true } : { forbidden: false, value: r.patch };
  });
}

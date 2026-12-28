import type { LeftoverFolder, LeftoverRemoveResult } from "../shared/leftover-worktrees.js";
import type { ReattachResult } from "./git-reattach-task-branch.js";
import type {
  TaskWorktreeRepair,
  TaskWorktreeRepairRequest,
  TaskWorktreeState,
} from "./git-task-worktree.js";
import type { BaseMergeCheck } from "./git-merge-check.js";
import { trackHostRequest } from "./host-holds.js";
import {
  REBASE_REMOTE_WORST_CASE_MS,
  TASK_WORKTREE_REPAIR_WORST_CASE_MS,
  WORKTREE_REMOVE_WORST_CASE_MS,
  WORKTREE_CHECKOUT_WORST_CASE_MS,
  WORKTREE_CREATE_WORST_CASE_MS,
  WORKTREE_GIT_TIMEOUT_MS,
} from "./git-worktree-timeouts.js";
import type { CloneResult } from "./git-clone.js";
import type { HostTransport } from "./agent-channel-tunnel.js";
import {
  exportWorktreeStateOverChannel,
  importWorktreeStateOverChannel,
} from "./remote-host-channel-transfers.js";
import type {
  ExportWorktreeStateResult,
  ImportWorktreeStateOptions,
  ImportWorktreeStateResult,
} from "./git-worktree-transfer.js";
import type { GitBranchOpResult, RebaseRemoteBranchResult } from "./git-branch-ops.js";
import type { BranchHeadComparison } from "./git-diff.js";
import type { BranchChanges, BranchChangesQuery } from "./git-branch-changes.js";
import type { AdoptRemoteHeadResult, HeadDivergenceInfo } from "./git-adopt-remote.js";
import type { WorktreeTipState } from "./worktree-tip-state.js";
import type { CommitContainment } from "./git-containment.js";
import type { RetireSetupWorktreeResult } from "./git-setup-worktree.js";
import type { CommitDetail, CommitLogEntry } from "./git-log.js";
import type { CloneHealth, RepairOutcome, RepairPlan } from "./git-doctor.js";
import type { GitDiffStats } from "./git-diff.js";
import type { GitBranchInfo, GitWorktreeInfo } from "./git-refs.js";
import type { GitHubRepoRef } from "./git-remote.js";
import type { GitPullResult } from "./git-pull.js";
import type { GitIdentity } from "./git-env.js";
import type { WorktreeIncludeOpts } from "./worktree-include.js";
import type {
  CheckoutWorktreeResult,
  ClearOrphanedTaskWorktreeResult,
  ClearStalePreviewWorktreeResult,
  CommitWipChangesResult,
  ResyncStaleWorktreeResult,
  CreateWorktreeResult,
  FetchForkPreviewBranchResult,
  PruneWorktreesResult,
  RemoveIfCleanResult,
  RemoveListedWorktreeResult,
} from "./git-worktree.js";
import type { DeleteBranchResult } from "./git-branch-delete.js";
import type { PushResult, ComparedPush } from "./git-push.js";
import {
  GIT_TIMEOUT_MS as GIT_STATUS_TIMEOUT_MS,
  toGitStatusFailure,
  type GitStatusResult,
} from "./git-status.js";
import { FETCH_ORIGIN_TIMEOUT_MS, GIT_TIMEOUT_MS as GIT_REFS_TIMEOUT_MS } from "./git-refs.js";
import { GIT_CLONE_TIMEOUT_MS, GIT_FETCH_TIMEOUT_MS } from "./git-run.js";
import { GIT_TIMEOUT_MS as GIT_DIFF_TIMEOUT_MS } from "./git-diff.js";
import { GIT_TIMEOUT_MS as GIT_LOG_TIMEOUT_MS } from "./git-log.js";
import { GIT_TIMEOUT_MS as GIT_BRANCH_DELETE_TIMEOUT_MS } from "./git-branch-delete.js";
import { PULL_FINISH_WORST_CASE_MS, PULL_WORST_CASE_MS } from "./git-pull.js";
import { LOCKFILE_LIST_TIMEOUT_MS, type TrackedLockfileList } from "./tracked-lockfiles.js";

// RemoteHostClient git facet (issue #3289 / #3625; convention in
// remote-host-devices.ts): the `/internal/git-*` and `/internal/git-worktree*`
// calls — reads (branch, status, branches, diffs, log, commits, health),
// branch ops (checkout, create, rebase, pull, delete, ensure), worktrees
// (create, checkout, remove, sync, prune, orphan and stale-preview clearing),
// task git (base ref, push, WIP commit, stale-worktree resync) and clone.
// Built from the client's own `request` (bound), so every call still goes
// through RemoteHostTransport — signing, assertAllowedUrl and
// redirect:"manual" live there and nowhere in this file. Imports only
// type/leaf modules, never the remote-host-client façade.

/** The client's `request`, bound. An omitted timeout means the client default. */
export type GitRequest = <T>(path: string, init?: RequestInit, timeoutMs?: number) => Promise<T>;

export interface GitClientDeps {
  request: GitRequest;
  hostId?: string;
  requestTransport?: () => HostTransport;
}

/** git-clone.ts's GIT_CLONE_TIMEOUT_MS is 10 min (one `git clone`), plus the
 * round-trip and the post-clone branch lookup. */
const GIT_CLONE_REQUEST_TIMEOUT_MS = GIT_CLONE_TIMEOUT_MS + 60_000;
/** git-run.ts's GIT_FETCH_TIMEOUT_MS is 5 min (one `git fetch`), plus the round-trip
 * and the cleanup of a killed fetch's partial pack. Without it the 5 s default gave
 * up long before a large fetch finished (issue #4061). */
const GIT_FETCH_REQUEST_TIMEOUT_MS = GIT_FETCH_TIMEOUT_MS + 30_000;
/** git-status.ts's GIT_TIMEOUT_MS (one `git status`), plus headroom. */
const GIT_STATUS_REQUEST_TIMEOUT_MS = GIT_STATUS_TIMEOUT_MS + 5_000;

// Plain reads whose own agent-side limit is 5 s or more (#4328): the default
// would give up before the agent's answer.
/** git-diff.ts: two numstat calls of GIT_TIMEOUT_MS each, plus headroom. */
const GIT_DIFF_REQUEST_TIMEOUT_MS = 2 * GIT_DIFF_TIMEOUT_MS + 10_000;
/** git-diff.ts's getFileDiff: up to three calls of GIT_TIMEOUT_MS. */
const GIT_FILE_DIFF_REQUEST_TIMEOUT_MS = 3 * GIT_DIFF_TIMEOUT_MS + 10_000;
/** The history routes: `git worktree list` (git-refs.ts), then git-log.ts's
 * repo probe and its `log` / `show`. */
const GIT_HISTORY_REQUEST_TIMEOUT_MS = GIT_REFS_TIMEOUT_MS + 2 * GIT_LOG_TIMEOUT_MS + 10_000;
/** git-branches runs its reads in parallel; the longest is the default base
 * ref's four git-refs.ts calls. */
const GIT_BRANCHES_REQUEST_TIMEOUT_MS = 4 * GIT_REFS_TIMEOUT_MS + 10_000;
/** `detail=1`: the branch list, those four calls, `branch --merged` and the
 * unpushed-tips log, in sequence. */
const GIT_BRANCHES_DETAIL_REQUEST_TIMEOUT_MS = 7 * GIT_REFS_TIMEOUT_MS + 10_000;
/** `fromSubdirectory=1` is one `git worktree list`. */
const GIT_WORKTREE_LIST_REQUEST_TIMEOUT_MS = GIT_REFS_TIMEOUT_MS + 5_000;

// Mutations (#4328): each is the sum of the agent's sequential git limits, plus
// headroom for their kill grace and the round trip.
/** git-worktree.ts's removeWorktreeIfClean: a status, then removeWorktree. */
const REMOVE_IF_CLEAN_WORST_CASE_MS = GIT_STATUS_TIMEOUT_MS + WORKTREE_REMOVE_WORST_CASE_MS;
/** The above, behind one queued sync on the same path's lock. */
const GIT_WORKTREE_REMOVE_REQUEST_TIMEOUT_MS =
  REMOVE_IF_CLEAN_WORST_CASE_MS + WORKTREE_GIT_TIMEOUT_MS + 10_000;
/** removeListedWorktree: `git worktree list`, then the removal above. */
const GIT_REMOVE_LISTED_REQUEST_TIMEOUT_MS =
  GIT_REFS_TIMEOUT_MS + GIT_WORKTREE_REMOVE_REQUEST_TIMEOUT_MS;
/** pruneWorktrees: one prune, then removeWorktreeIfClean per orphan, in turn. */
const gitPruneRequestTimeoutMs = (orphans: number, finishing: number): number =>
  WORKTREE_GIT_TIMEOUT_MS +
  orphans * REMOVE_IF_CLEAN_WORST_CASE_MS +
  // A cut-off removal asks git twice more before it removes.
  finishing * 2 * WORKTREE_GIT_TIMEOUT_MS +
  30_000;
/** pruneWorktreeMetadata: one `git worktree prune`. */
const GIT_PRUNE_METADATA_REQUEST_TIMEOUT_MS = WORKTREE_GIT_TIMEOUT_MS + 10_000;
/** clearOrphanedTaskWorktree (#4350), in git calls that run in sequence: one
 * status; removeWorktree; five git-worktree(-failed-add).ts calls (the branch
 * lookup, a second prune, and the delete's rev-parse, merge-base and
 * update-ref); five git-refs.ts reads (the default base ref's up to four
 * lookups and the delete's worktree list). The allowance is for the delete of a
 * leftover that is not a repository: it has no time limit, and one holding
 * node_modules is slow on a loaded Windows host. */
const GIT_CLEAR_ORPHAN_DELETE_ALLOWANCE_MS = 180_000;
const GIT_CLEAR_ORPHAN_REQUEST_TIMEOUT_MS =
  GIT_STATUS_TIMEOUT_MS +
  WORKTREE_REMOVE_WORST_CASE_MS +
  5 * WORKTREE_GIT_TIMEOUT_MS +
  5 * GIT_REFS_TIMEOUT_MS +
  GIT_CLEAR_ORPHAN_DELETE_ALLOWANCE_MS;
/** git-branch-delete.ts: up to four calls (probe, for-each-ref, worktree list,
 * `branch -d`). */
const GIT_BRANCH_DELETE_REQUEST_TIMEOUT_MS = 4 * GIT_BRANCH_DELETE_TIMEOUT_MS + 15_000;
/** git-pull.ts's worst cases, plus headroom. */
export const GIT_PULL_REQUEST_TIMEOUT_MS = PULL_WORST_CASE_MS + 15_000;
const GIT_PULL_FINISH_REQUEST_TIMEOUT_MS = PULL_FINISH_WORST_CASE_MS + 15_000;
/** commitWipChanges: `rev-parse`, `add -u`, `ls-files`, `add`, `commit`. */
const GIT_COMMIT_WIP_REQUEST_TIMEOUT_MS = 5 * WORKTREE_GIT_TIMEOUT_MS + 15_000;
/** resyncStaleWorktree: eight git calls, ending in `reset --hard`. */
const GIT_RESYNC_REQUEST_TIMEOUT_MS = 8 * WORKTREE_GIT_TIMEOUT_MS + 15_000;
// A `fetch=1` diff-stats read runs `fetchOriginForGate` on the agent first. Its
// worst case: up to 4 default-branch lookups (10 s each), a 60 s fetch of the
// default branch, the 60 s full-fallback fetch and the 10 s origin probe
// (~170 s). After it the route still runs two fresh numstat calls (2 x 5 s),
// `branchExistsOnOrigin`'s `ls-remote` (60 s) and the upstream workflow-files
// read (5 s): ~245 s in all, plus kill grace.
const GIT_DIFF_FETCH_REQUEST_TIMEOUT_MS = 260_000;
// Issue #1851 — the health check runs `git fsck --connectivity-only`; the
// doctor's per-call budget is 30s, so 2x plus round-trip headroom.
const GIT_HEALTH_REQUEST_TIMEOUT_MS = 75_000;
// Issue #1896 — the repair does quarantine, fetch --prune, index rebuild and
// a second fsck; several 30s calls' worth.
const GIT_REPAIR_REQUEST_TIMEOUT_MS = 180_000;
// #4317 — git-branch-changes.ts's read runs in sequence: resolveCommitSha and
// isAncestorOf (10 s each), getDefaultBaseRef's up to 3 lookups (10 s each
// allowed for them) and the 15 s diff: 65 s, plus headroom. A shorter budget
// reports a slow host as unreachable, which drops its branch files from the hold.
const GIT_CHANGED_FILES_REQUEST_TIMEOUT_MS = 80_000;
// Issue #1672 — guarded checkout/create/rebase sit above the agent's worst case
// so a proxy timeout never reports a healthy host as unreachable.
const GIT_BRANCH_OP_REQUEST_TIMEOUT_MS = 60_000;
// Issue #4333 — rebase-remote runs a `git worktree add`, so this waits longer
// than its worst case, plus headroom. rebase and branch-pull share it.
const GIT_REBASE_REQUEST_TIMEOUT_MS = REBASE_REMOTE_WORST_CASE_MS + 30_000;

// #484 — the four task-git proxy calls each wrap an agent-side git
// shell-out with its own timeout (git-push.ts/git-refs.ts/git-status.ts/
// git-worktree.ts), every one of which is already well above the client's
// 5s default. Without an override here, this client would raise
// HostUnreachableError while the agent's own git call is still running —
// e.g. reporting push-failed on a branch that actually landed. Each constant
// below is the agent-side budget plus headroom, following the same "real,
// non-error delay this proxy must not preempt" reasoning as the previews
// facet's PREVIEW_REQUEST_TIMEOUT_MS (remote-host-previews.ts) and the
// sessions facet's UPLOAD_REQUEST_TIMEOUT_MS (remote-host-sessions.ts).
/** git-push.ts's GIT_TIMEOUT_MS is 120s (one `git push`, raised from 30s so
 * `--no-verify` doesn't have to also budget for a target repo's own
 * pre-push hook — see that file's header comment). Before that push the agent
 * may spend 30s fetching the branch and 30s fetching the default branch
 * (git-push-foreign.ts), plus its local compare reads. Kept above that sum
 * on purpose: falling behind it here is exactly the failure
 * mode this whole block's own comment warns against — reporting
 * push-failed/host-unreachable on a remote push that's still legitimately
 * running. */
const GIT_PUSH_REQUEST_TIMEOUT_MS = 200_000;
/** The route's worst case: two fetches of FETCH_ORIGIN_TIMEOUT_MS (the default
 * branch only, then the full fallback), plus up to 15 sequential 10 s git
 * calls around them (repo probe, two default-branch lookups of up to 4
 * calls each, the origin probe and the route's resolveCommitSha: 11; then the
 * longest branch, since=: three parallel resolveCommitSha, two merge-bases and
 * an ancestry check: 4), plus the kill grace of each. */
const GIT_BASE_REF_REQUEST_TIMEOUT_MS = 2 * FETCH_ORIGIN_TIMEOUT_MS + 15 * 10_000 + 40_000;
// Branch, tree and ancestry lookups can each take up to 10 seconds.
const GIT_COMPARE_REQUEST_TIMEOUT_MS = 65_000;
// inspectHeadDivergence runs up to 14 sequential 10s git calls (two
// resolveCommitSha, symbolic-ref, operationInProgress's rebase + three
// rev-parse probes, status, two rev-lists, cherry and log, plus the base's
// resolveCommitSha and rev-list), plus headroom.
const GIT_INSPECT_DIVERGENCE_REQUEST_TIMEOUT_MS = 14 * 10_000 + 15_000;
// inspectHeadDivergence plus `git reset --hard` (10s) and headroom.
const GIT_ADOPT_REMOTE_REQUEST_TIMEOUT_MS = 15 * 10_000 + 15_000;

// Issue #345 — a dock-preview worktree's sync (`git reset --hard`) can take
// longer than the client's 5s default on a large repo: the agent's own runGit
// allows 15s (WORKTREE_GIT_TIMEOUT_MS) per invocation before it gives up, so
// this needs real headroom beyond that, or a request could abort the instant
// before the agent's response arrived. Distinct from the previews facet's
// PREVIEW_REQUEST_TIMEOUT_MS (that one covers the browser dev-server proxy, an
// unrelated "preview" — dock-preview worktrees are a different feature despite
// the name collision).
const GIT_WORKTREE_REQUEST_TIMEOUT_MS = 45_000;

// Issue #4643 — force-remove waits longer than the host's worst case, so the
// primary never gives up on a removal that is still running.
const GIT_FORCE_REMOVE_REQUEST_TIMEOUT_MS = WORKTREE_REMOVE_WORST_CASE_MS + 30_000;

// Issue #4329 — the two calls that run a `git worktree add` wait longer than
// the agent's worst case, cleanup after a failed add included, plus headroom.
const GIT_WORKTREE_CREATE_REQUEST_TIMEOUT_MS = WORKTREE_CREATE_WORST_CASE_MS + 30_000;
const GIT_WORKTREE_CHECKOUT_REQUEST_TIMEOUT_MS = WORKTREE_CHECKOUT_WORST_CASE_MS + 30_000;

const GIT_TASK_WORKTREE_REPAIR_REQUEST_TIMEOUT_MS = TASK_WORKTREE_REPAIR_WORST_CASE_MS + 30_000;

// Issue #3428 — ensure-branch runs check-ref-format, rev-parse and a `git
// fetch` from origin (git-worktree.ts's runGit allows 15 s each): a slow
// remote needs more than the default, so the same budget as a branch op.
const GIT_ENSURE_BRANCH_REQUEST_TIMEOUT_MS = 60_000;
// Issue #3717 — git-workflow-approval.ts's workflowChangeStillMatches runs up
// to ~8 sequential strict git calls (10 s cap each). The 5 s client default
// would silently degrade a slow host to "held" and cost the operator another
// approval round, so it gets a branch-op-sized budget.
const GIT_WORKFLOW_COVERS_REQUEST_TIMEOUT_MS = 60_000;
// tracked-lockfiles.ts's LOCKFILE_LIST_TIMEOUT_MS is 15s (one `git ls-files`).
// The request budget sits above it so a slow listing is not reported as the
// host being down while git is still reading.
const GIT_LOCKFILES_REQUEST_TIMEOUT_MS = LOCKFILE_LIST_TIMEOUT_MS + 5_000;

// Issue #2991 — the dashboard's git-status / git-diff batches ask the agent for
// the same (cwd[, base]) once per session and once per open tab. A successful
// read is shared for this long, and concurrent misses join one request. Kept
// under the dashboard's 4 s live-refresh tick so a single tab still sees a new
// read every tick; `fresh` reads (the push / workflow gates) bypass it.
const GIT_READ_CACHE_TTL_MS = 3_000;

function jsonPost(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** #4682 — a `git status` per worktree, in turn. */
const GIT_LEFTOVER_LIST_REQUEST_TIMEOUT_MS = 120_000;
/** #4682 — the status, a walk of the tree for another volume (slow with a
 * node_modules on a loaded Windows host), then the removal. */
const GIT_LEFTOVER_REMOVE_REQUEST_TIMEOUT_MS =
  GIT_STATUS_TIMEOUT_MS + 180_000 + WORKTREE_REMOVE_WORST_CASE_MS + 30_000;

export function createGitClient({ request, hostId, requestTransport }: GitClientDeps) {
  const q = (cwd: string) => `?cwd=${encodeURIComponent(cwd)}`;

  // Issue #2991: shared git-status / git-diff reads, keyed by call + cwd[+ base].
  // One facet per client, so still one cache per host.
  const gitReadCache = new Map<string, { ts: number; result: unknown }>();
  const gitReadInFlight = new Map<string, Promise<unknown>>();

  /** Issue #2991: shares one agent round trip between callers asking for the
   * same read — concurrent misses join the in-flight request, and a success is
   * reused for GIT_READ_CACHE_TTL_MS. Failures are never cached. A `fresh`
   * read always goes to the agent and never joins another request or serves
   * from the cache, so the dirty-tree and workflow gates can never see a
   * shared or stale result; its success is still written, so it also refreshes
   * what the next cached caller sees (the local getGitStatus does the same). */
  function sharedGitRead<T>(key: string, fresh: boolean, fetch: () => Promise<T>): Promise<T> {
    const remember = (result: T): T => {
      const ts = Date.now();
      for (const [k, v] of gitReadCache) {
        if (ts - v.ts >= GIT_READ_CACHE_TTL_MS) gitReadCache.delete(k);
      }
      gitReadCache.set(key, { ts, result });
      return result;
    };
    if (fresh) return fetch().then(remember);
    const hit = gitReadCache.get(key);
    if (hit && Date.now() - hit.ts < GIT_READ_CACHE_TTL_MS) {
      return Promise.resolve(hit.result as T);
    }
    const inFlight = gitReadInFlight.get(key);
    if (inFlight) return inFlight as Promise<T>;
    const run = fetch()
      .then(remember)
      .finally(() => {
        gitReadInFlight.delete(key);
      });
    gitReadInFlight.set(key, run);
    return run;
  }

  return {
    githubRepo(cwd: string): Promise<GitHubRepoRef | null> {
      return request(`/internal/github-repo${q(cwd)}`);
    },

    branch(cwd: string): Promise<string | null> {
      return request(`/internal/git-branch${q(cwd)}`);
    },

    /** Tracked lockfiles under `cwd` (#3594) — `POST /internal/git-lockfiles`.
     * `{ ok: false }` is git failing to list, not a missing route: an older
     * agent 404s, and viaRemote reports that as unsupported. */
    trackedLockfiles(cwd: string): Promise<TrackedLockfileList> {
      return request<TrackedLockfileList>(
        "/internal/git-lockfiles",
        jsonPost({ cwd }),
        GIT_LOCKFILES_REQUEST_TIMEOUT_MS,
      );
    },

    /** Mirrors `/internal/git-status`'s `{ isRepo, status }` shape exactly (see
     * that route's own comment) — `isRepo: false` is durable "not a repo",
     * `isRepo: true, status: null` is a transient `git status` failure on the
     * agent side. Callers must not collapse these back into a single
     * `GitStatus | null` — that's the exact ambiguity this shape exists to
     * avoid. `opts.fresh` (#484) requests the same cache-bypassing read
     * task-promote.ts's local dirty-tree gate already uses — a stale "clean"
     * result could let a push silently exclude work committed moments ago
     * (see the route's own comment). Every existing caller (sidebar
     * polls) omits it and keeps the cached read, at the default timeout. */
    status(cwd: string, opts?: { fresh?: boolean }): Promise<GitStatusResult> {
      return sharedGitRead(`status\0${cwd}`, opts?.fresh === true, () =>
        request<Omit<GitStatusResult, "problem"> & { problem?: unknown }>(
          `/internal/git-status${q(cwd)}${opts?.fresh ? "&fresh=1" : ""}`,
          undefined,
          GIT_STATUS_REQUEST_TIMEOUT_MS,
        ).then(({ problem, ...rest }) => {
          // Issue #1612: `problem` is optional (old agents omit it) and validated
          // here so nothing downstream trusts the agent's raw payload.
          const validated = toGitStatusFailure(problem);
          return validated ? { ...rest, problem: validated } : rest;
        }),
      );
    },

    /** Local branches + worktrees (issue #162), plus remote-tracking branches
     * (issue #271's base-ref picker) for a remote-hosted project's Source
     * Control — same reasoning as `status` above. `detail` (issue #442)
     * mirrors the public route's `?detail=1` — omitted (not `&detail=0`) when
     * falsy, matching every other optional query param in this file. */
    branches(
      cwd: string,
      detail?: boolean,
    ): Promise<{
      branches: GitBranchInfo[];
      worktrees: GitWorktreeInfo[];
      remoteBranches: string[];
      // Issue #271 follow-up — absent on an older agent build that predates
      // this field (same degradation convention as the rest of this file's
      // optional response fields); `null` when the agent resolved it and
      // found no usable default. Both cases mean "the caller should fall
      // back to the current branch."
      defaultBranch?: string | null;
    } | null> {
      return request(
        `/internal/git-branches${q(cwd)}${detail ? "&detail=1" : ""}`,
        undefined,
        detail ? GIT_BRANCHES_DETAIL_REQUEST_TIMEOUT_MS : GIT_BRANCHES_REQUEST_TIMEOUT_MS,
      );
    },

    /** The worktrees of the repository holding `cwd`, which need not be its
     * root. An older agent ignores the flag and answers for a root only. */
    worktreesFromSubdirectory(cwd: string): Promise<{ worktrees: GitWorktreeInfo[] } | null> {
      return request(
        `/internal/git-branches${q(cwd)}&fromSubdirectory=1`,
        undefined,
        GIT_WORKTREE_LIST_REQUEST_TIMEOUT_MS,
      );
    },

    /** Creates a worktree on this agent's own filesystem (issue #271's
     * launcher-toggle/promote flows) — mirrors /internal/git-worktree's
     * `{cwd, baseRef, seed, branchName?}` -> `CreateWorktreeResult` shape
     * (issue #677: `{created, path?, branch?, reason?, detail?}`, not a bare
     * `{path, branch} | null`). Unlike the read-only git methods above, a
     * `created: false` result here isn't folded into an empty/absent value by
     * the caller — it means creation genuinely failed and the caller
     * (session-lifecycle.ts) must not proceed to spawn a session against a
     * worktree that doesn't exist. Passes GIT_WORKTREE_CREATE_REQUEST_TIMEOUT_MS
     * explicitly (Hermes-style fix found during #677's research) — a
     * slow-but-legitimate remote `git worktree add` must not time out at the
     * client's 5s default well before the git call itself would have. */
    createWorktree(
      cwd: string,
      baseRef: string,
      seed: string,
      branchName?: string,
      opts?: WorktreeIncludeOpts,
    ): Promise<CreateWorktreeResult> {
      return request(
        "/internal/git-worktree",
        // An agent that predates copyWorktreeInclude strips it (ajv's
        // removeAdditional) and cuts the worktree without the copy.
        jsonPost({ cwd, baseRef, seed, branchName, ...opts }),
        GIT_WORKTREE_CREATE_REQUEST_TIMEOUT_MS,
      );
    },

    /** Removes a task worktree on this agent's own filesystem — only when
     * clean (issue #283). Mirrors /internal/git-worktree/remove's
     * `{worktreePath, parentCwd?}` -> `RemoveIfCleanResult` shape. */
    removeWorktreeIfClean(worktreePath: string, parentCwd?: string): Promise<RemoveIfCleanResult> {
      return request(
        "/internal/git-worktree/remove",
        jsonPost({ worktreePath, parentCwd }),
        GIT_WORKTREE_REMOVE_REQUEST_TIMEOUT_MS,
      );
    },

    /** #4682 — an older agent 404s (throws). */
    async leftoverWorktrees(cwd: string, name?: string): Promise<LeftoverFolder[]> {
      const only = name === undefined ? "" : `&name=${encodeURIComponent(name)}`;
      const result = await request<{ folders: LeftoverFolder[] }>(
        `/internal/git-worktree/leftovers${q(cwd)}${only}`,
        undefined,
        GIT_LEFTOVER_LIST_REQUEST_TIMEOUT_MS,
      );
      return result.folders;
    },

    removeLeftoverWorktree(
      cwd: string,
      name: string,
      force: boolean,
    ): Promise<LeftoverRemoveResult> {
      return request(
        "/internal/git-worktree/leftovers/remove",
        jsonPost({ cwd, name, force }),
        GIT_LEFTOVER_REMOVE_REQUEST_TIMEOUT_MS,
      );
    },

    /** Checks out an EXISTING branch into a fresh detached-HEAD worktree on
     * this agent's own filesystem — the dock-preview flow (issue #345).
     * Mirrors /internal/git-worktree/checkout's `{cwd, branch}` ->
     * `{path, branch} | null` shape. Distinct from `createWorktree` above (a
     * NEW branch from a baseRef). */
    checkoutBranchWorktree(
      cwd: string,
      branch: string,
      opts?: WorktreeIncludeOpts,
    ): Promise<CheckoutWorktreeResult> {
      return request(
        "/internal/git-worktree/checkout",
        // Issue #3620 — `reportFailure` asks for git's stderr instead of a
        // bare null. An agent that predates it strips the field (ajv's
        // removeAdditional) and keeps answering null, which callers still
        // read as a detail-less failure.
        jsonPost({ cwd, branch, ...opts, reportFailure: true }),
        GIT_WORKTREE_CHECKOUT_REQUEST_TIMEOUT_MS,
      );
    },

    /** Force-removes a dock-preview worktree on this agent's own filesystem
     * (issue #345) — mirrors /internal/git-worktree/force-remove's
     * `{worktreePath, parentCwd?}` -> `{removed: boolean}` shape. Distinct
     * from `removeWorktreeIfClean` above (never `--force`). */
    async removeWorktree(worktreePath: string, parentCwd?: string): Promise<boolean> {
      const result = await request<{ removed: boolean }>(
        "/internal/git-worktree/force-remove",
        jsonPost({ worktreePath, parentCwd }),
        GIT_FORCE_REMOVE_REQUEST_TIMEOUT_MS,
      );
      return result.removed;
    },

    /** Resets a dock-preview worktree on this agent's own filesystem to the
     * current tip of a LOCAL branch ref (issue #345's worktreeRefresh
     * live-sync tick) — mirrors /internal/git-worktree/sync's
     * `{worktreePath, branch}` -> `{synced: boolean}` shape. */
    async syncWorktree(worktreePath: string, branch: string): Promise<boolean> {
      const result = await request<{ synced: boolean }>(
        "/internal/git-worktree/sync",
        jsonPost({ worktreePath, branch }),
        GIT_WORKTREE_REQUEST_TIMEOUT_MS,
      );
      return result.synced;
    },

    /** Removes the explicitly-named orphan task worktrees in `orphanPaths` on
     * this agent's own filesystem (issue #283) — mirrors
     * /internal/git-worktree/prune's `{cwd, orphanPaths}` ->
     * `PruneWorktreesResult` shape. See git-worktree.ts's pruneWorktrees doc
     * comment for why this takes an explicit delete list rather than
     * figuring out orphans on the agent side. */
    pruneWorktrees(
      cwd: string,
      orphanPaths: string[],
      finishRemovalPaths?: string[],
    ): Promise<PruneWorktreesResult> {
      return request(
        "/internal/git-worktree/prune",
        // An agent that predates `finishRemovalPaths` drops it and keeps the folder.
        jsonPost({ cwd, orphanPaths, finishRemovalPaths }),
        gitPruneRequestTimeoutMs(orphanPaths.length, finishRemovalPaths?.length ?? 0),
      );
    },

    /** task-claim.ts's pre-claim orphan clearing on this agent's own
     * filesystem (issue #283) — mirrors
     * /internal/git-worktree/clear-orphan's `{cwd, worktreePath, branchName}`
     * -> `ClearOrphanedTaskWorktreeResult` shape.
     *
     * Issue #3229 — `abandonedBranchNames` names the branches the task row
     * records as abandoned (a "Start fresh" left them on this host, with the
     * worker's commits); the agent never deletes one of them. An agent that
     * predates the field simply ignores it — the primary's own branch-name
     * derivation is what keeps the two apart in the first place. */
    clearOrphanedTaskWorktree(
      cwd: string,
      worktreePath: string,
      branchName: string,
      abandonedBranchNames?: readonly string[],
    ): Promise<ClearOrphanedTaskWorktreeResult> {
      return request(
        "/internal/git-worktree/clear-orphan",
        jsonPost({
          cwd,
          worktreePath,
          branchName,
          ...(abandonedBranchNames && abandonedBranchNames.length > 0
            ? { abandonedBranchNames }
            : {}),
        }),
        GIT_CLEAR_ORPHAN_REQUEST_TIMEOUT_MS,
      );
    },

    /** Deletes a local branch on this agent's own filesystem (issue #442) —
     * mirrors /internal/git-branch-delete's `{cwd, name, force?}` ->
     * `DeleteBranchResult` shape. Always 200 with a reason envelope, never a
     * 5xx for a git-level refusal (see that route's own comment). */
    deleteBranch(
      cwd: string,
      name: string,
      force?: boolean,
      fromSubdirectory?: boolean,
    ): Promise<DeleteBranchResult> {
      return request(
        "/internal/git-branch-delete",
        jsonPost({ cwd, name, force, fromSubdirectory }),
        GIT_BRANCH_DELETE_REQUEST_TIMEOUT_MS,
      );
    },

    /** Removes any worktree `git worktree list` itself reports on this
     * agent's own filesystem (issue #442) — mirrors
     * /internal/git-worktree/remove-listed's `{cwd, worktreePath, force?}` ->
     * `RemoveListedWorktreeResult` shape. Unlike `removeWorktreeIfClean`
     * above, not scoped to task worktrees — see git-worktree.ts's
     * removeListedWorktree doc comment. */
    removeListedWorktree(
      cwd: string,
      worktreePath: string,
      force?: boolean,
    ): Promise<RemoveListedWorktreeResult> {
      return request(
        "/internal/git-worktree/remove-listed",
        jsonPost({ cwd, worktreePath, force }),
        GIT_REMOVE_LISTED_REQUEST_TIMEOUT_MS,
      );
    },

    /** Clears stale worktree administrative metadata (`git worktree prune`)
     * on this agent's own filesystem (issue #442) — mirrors
     * /internal/git-worktree/prune-metadata's `{cwd}` -> `{pruned: boolean}`
     * shape. Never removes a worktree that still exists on disk. */
    pruneWorktreeMetadata(cwd: string): Promise<{ pruned: boolean }> {
      return request(
        "/internal/git-worktree/prune-metadata",
        jsonPost({ cwd }),
        GIT_PRUNE_METADATA_REQUEST_TIMEOUT_MS,
      );
    },

    /** Diff stats (issue #202) for a session's effective cwd on a remote host
     * — mirrors `status`'s `{ isRepo, stats }` shape for the same "durable
     * not-a-repo vs. transient git failure" reason. Passes an optional
     * `baseRef` (e.g. `origin/main`) so the diff is computed against the
     * merge-base of that ref instead of just HEAD (issue #262 follow-up). */
    diffStats(
      cwd: string,
      baseRef?: string,
      opts: { fresh?: boolean; fetch?: boolean; branch?: string } = {},
    ): Promise<{
      isRepo: boolean;
      stats: GitDiffStats | null;
      baseResolved?: boolean;
      strictHistory?: boolean;
      /** Capability flag, sent whenever `opts.fetch` is set by an agent build
       * that supports filtering out workflow files already identical to the
       * freshly fetched default branch tip (the filter itself only runs when
       * fetch succeeds and `baseRef` resolves). Absent from an older agent. */
      workflowFilesAgainstBase?: boolean;
      /** Only with `opts.fetch`, from an agent that supports it: whether the
       * agent's `git fetch origin` succeeded. Absent from an older agent. */
      fetched?: boolean;
      /** Only with `opts.fetch`: the base ref `AUTO` resolved to on the agent. */
      baseRef?: string | null;
      /** Only with `opts.fetch`, and only when the branch's own workflow
       * listing is empty: workflow paths the base changed since the merge-base. */
      upstreamWorkflowFiles?: string[];
      /** Only with `opts.branch` (and a successful fetch), from an agent that
       * supports it: whether that branch already exists on origin. Omitted when the
       * agent could not tell. */
      branchOnOrigin?: boolean;
    }> {
      return sharedGitRead(`diff\0${cwd}\0${baseRef ?? ""}`, opts.fresh === true, () => {
        let url = `/internal/git-diff${q(cwd)}`;
        if (baseRef) url += `&base=${encodeURIComponent(baseRef)}`;
        if (opts.fresh) url += "&fresh=1";
        if (opts.fetch) url += "&fetch=1";
        if (opts.fetch && opts.branch) url += `&branch=${encodeURIComponent(opts.branch)}`;
        return request(
          url,
          undefined,
          opts.fetch ? GIT_DIFF_FETCH_REQUEST_TIMEOUT_MS : GIT_DIFF_REQUEST_TIMEOUT_MS,
        );
      });
    },

    /** The files a task branch changed (#4317) — git-branch-changes.ts's read,
     * on this agent's filesystem. An older agent 404s (throws). */
    changedFiles(query: BranchChangesQuery): Promise<{ changes: BranchChanges | null }> {
      let url = `/internal/git-changed-files${q(query.cwd)}&base=${encodeURIComponent(query.baseSha)}`;
      if (query.worktreePath) url += `&worktree=${encodeURIComponent(query.worktreePath)}`;
      if (query.branch) url += `&branch=${encodeURIComponent(query.branch)}`;
      if (query.knownKey) url += `&known=${encodeURIComponent(query.knownKey)}`;
      return request(url, undefined, GIT_CHANGED_FILES_REQUEST_TIMEOUT_MS);
    },

    /** Workflow-approval carry-forward (#3717): whether the branch's
     * `.github/workflows` change at `headSha` is verifiably the one approved
     * at `approvedSha`, read strictly on the host. Never cached: the gate
     * asks right before an elevated push. An older agent 404s (throws). */
    workflowApprovalCovers(
      cwd: string,
      approvedSha: string,
      headSha: string,
    ): Promise<{ covers: boolean }> {
      return request(
        `/internal/git-workflow-covers${q(cwd)}&approved=${encodeURIComponent(approvedSha)}&head=${encodeURIComponent(headSha)}`,
        undefined,
        GIT_WORKFLOW_COVERS_REQUEST_TIMEOUT_MS,
      );
    },

    /** The `.github/workflows` patch at `headSha`, read strictly on the host.
     * The host fetches first, hence the longer timeout. An older agent 404s
     * (throws). */
    workflowDiff(
      cwd: string,
      headSha: string,
    ): Promise<{ patch: string | null; truncated?: boolean }> {
      return request(
        `/internal/git-workflow-diff${q(cwd)}&head=${encodeURIComponent(headSha)}`,
        undefined,
        GIT_DIFF_FETCH_REQUEST_TIMEOUT_MS,
      );
    },

    /** Per-file unified diff (issue #262) for a remote-hosted session's cwd —
     * runs `git diff [base]...HEAD -- <path>` on this agent's filesystem.
     * Returns `{ patch }` where `patch` is the raw unified diff text or null. */
    fileDiff(cwd: string, filePath: string, baseRef?: string): Promise<{ patch: string | null }> {
      let url = `/internal/git-file-diff${q(cwd)}&path=${encodeURIComponent(filePath)}`;
      if (baseRef) url += `&base=${encodeURIComponent(baseRef)}`;
      return request(url, undefined, GIT_FILE_DIFF_REQUEST_TIMEOUT_MS);
    },

    /** Commit history (issue #1969) for a remote-hosted project's Git view —
     * mirrors /internal/git-log. `worktree` scopes it to one of the project's
     * worktrees; the agent answers `forbidden: true` when it isn't one. */
    log(
      cwd: string,
      opts: { worktree?: string; skip: number; limit: number; scope: "all" | "head" },
    ): Promise<{ commits: CommitLogEntry[] | null; forbidden?: boolean }> {
      let url = `/internal/git-log${q(cwd)}&skip=${opts.skip}&limit=${opts.limit}&scope=${opts.scope}`;
      if (opts.worktree) url += `&worktree=${encodeURIComponent(opts.worktree)}`;
      return request(url, undefined, GIT_HISTORY_REQUEST_TIMEOUT_MS);
    },

    /** One commit's message and changed files — mirrors /internal/git-commit. */
    commit(
      cwd: string,
      sha: string,
      worktree?: string,
    ): Promise<{ detail: CommitDetail | null; forbidden?: boolean }> {
      let url = `/internal/git-commit${q(cwd)}&sha=${encodeURIComponent(sha)}`;
      if (worktree) url += `&worktree=${encodeURIComponent(worktree)}`;
      return request(url, undefined, GIT_HISTORY_REQUEST_TIMEOUT_MS);
    },

    /** One file's patch within a commit — mirrors /internal/git-commit-file. */
    commitFile(
      cwd: string,
      sha: string,
      filePath: string,
      worktree?: string,
    ): Promise<{ patch: string | null; forbidden?: boolean }> {
      let url = `/internal/git-commit-file${q(cwd)}&sha=${encodeURIComponent(sha)}&path=${encodeURIComponent(filePath)}`;
      if (worktree) url += `&worktree=${encodeURIComponent(worktree)}`;
      return request(url, undefined, GIT_HISTORY_REQUEST_TIMEOUT_MS);
    },

    /** Runs `git fetch origin` on this agent's filesystem (issue #369 —
     * background auto-fetch and manual fetch button). Returns
     * `{ success, error? }` so the caller can distinguish a git-level failure
     * from a host-reachability 5xx.
     *
     * `skipped: true` means the clone was busy — a repair was working on it
     * (issue #1896) — so the fetch did not run. That is not a failure, and the
     * caller must not report it as one. */
    fetch(
      cwd: string,
      token?: string,
    ): Promise<{ success: boolean; error?: string; skipped?: boolean; timedOut?: boolean }> {
      const url = `/internal/git-fetch${q(cwd)}`;
      // The optional read token rides a header on the signed channel, never the
      // URL. An agent too old to know it ignores the header and fetches plain.
      return token
        ? request(url, { headers: { "x-mullion-git-token": token } }, GIT_FETCH_REQUEST_TIMEOUT_MS)
        : request(url, undefined, GIT_FETCH_REQUEST_TIMEOUT_MS);
    },

    fetchBranch(
      cwd: string,
      branch: string,
      token?: string,
    ): Promise<{ success: boolean; error?: string; skipped?: boolean; timedOut?: boolean }> {
      const url = `/internal/git-fetch${q(cwd)}&branch=${encodeURIComponent(branch)}`;
      return token
        ? request(url, { headers: { "x-mullion-git-token": token } }, GIT_FETCH_REQUEST_TIMEOUT_MS)
        : request(url, undefined, GIT_FETCH_REQUEST_TIMEOUT_MS);
    },

    /** Issue #1851 — the READ-ONLY clone health check on this agent's
     * filesystem. Returns the doctor's CloneHealth shape. Its own timeout:
     * the agent-side check runs `git fsck`, which has a 30s budget of its
     * own — see GIT_HEALTH_REQUEST_TIMEOUT_MS above. */
    health(cwd: string): Promise<CloneHealth> {
      return request(`/internal/git-health${q(cwd)}`, undefined, GIT_HEALTH_REQUEST_TIMEOUT_MS);
    },

    /** Issue #1896 — the clone REPAIR on this agent's filesystem, and the
     * read-only PLAN of what it would do.
     *
     * Without `confirm` the agent returns the plan (computed from reads only —
     * nothing is touched); with `confirm: true` it runs the repair and returns
     * what it actually did.
     *
     * Its own timeout: the repair does more than the check — quarantine, a
     * `git fetch origin --prune`, the index rebuild and a second `git fsck` —
     * and the doctor's per-git-call budget is 30s, so the worst case is several
     * calls' worth. The default 5s would abandon the request and report a
     * healthy host as unreachable — see GIT_REPAIR_REQUEST_TIMEOUT_MS above. */
    repair(cwd: string, opts: { confirm?: boolean } = {}): Promise<RepairPlan | RepairOutcome> {
      return request(
        "/internal/git-repair",
        jsonPost({ cwd, confirm: opts.confirm === true }),
        GIT_REPAIR_REQUEST_TIMEOUT_MS,
      );
    },

    /** Runs a fast-forward `git pull` on this agent's filesystem (issue #745).
     * Returns `{ pulled: boolean, reason?, detail? }` matching runGitPull's
     * GitPullResult shape. */
    pull(cwd: string): Promise<GitPullResult> {
      return request("/internal/git-pull", jsonPost({ cwd }), GIT_PULL_REQUEST_TIMEOUT_MS);
    },

    /** Finishes a cut-off pull (#4549). Its own path, so that an agent too old
     * to know it answers 404 and changes nothing: on the pull path it would
     * drop the unknown field and pull. */
    finishPull(cwd: string, confirm: string[] = []): Promise<GitPullResult> {
      return request(
        "/internal/git-pull-finish",
        jsonPost({ cwd, confirm }),
        GIT_PULL_FINISH_REQUEST_TIMEOUT_MS,
      );
    },

    /** The guarded checkout / create / rebase on this agent's filesystem
     * (issue #1672) — mirror /internal/git-checkout, /internal/git-branch-create
     * and /internal/git-rebase, each returning git-branch-ops.ts's
     * GitBranchOpResult. */
    checkout(cwd: string, branch: string): Promise<GitBranchOpResult> {
      return request(
        "/internal/git-checkout",
        jsonPost({ cwd, branch }),
        GIT_BRANCH_OP_REQUEST_TIMEOUT_MS,
      );
    },

    branchCreate(
      cwd: string,
      name: string,
      startPoint: string,
      checkout?: boolean,
    ): Promise<GitBranchOpResult> {
      return request(
        "/internal/git-branch-create",
        jsonPost({ cwd, name, startPoint, checkout }),
        GIT_BRANCH_OP_REQUEST_TIMEOUT_MS,
      );
    },

    rebase(cwd: string, onto?: string): Promise<GitBranchOpResult> {
      return request(
        "/internal/git-rebase",
        jsonPost({ cwd, onto }),
        GIT_REBASE_REQUEST_TIMEOUT_MS,
      );
    },

    rebaseRemote(cwd: string, branch: string, onto: string): Promise<RebaseRemoteBranchResult> {
      return request(
        "/internal/git-rebase-remote",
        jsonPost({ cwd, branch, onto }),
        GIT_REBASE_REQUEST_TIMEOUT_MS,
      );
    },

    /** Issue #3068 — mirrors /internal/git-branch-pull (git-branch-ops.ts's
     * pullBranch). An agent that predates it answers 404. */
    branchPull(
      cwd: string,
      branch: string,
      expectedWorktree: string | null,
    ): Promise<GitBranchOpResult> {
      return request(
        "/internal/git-branch-pull",
        jsonPost({ cwd, branch, expectedWorktree }),
        // A fetch and a fast-forward merge: the rebase's budget, not a checkout's.
        GIT_REBASE_REQUEST_TIMEOUT_MS,
      );
    },

    /** Resolves this agent's default base ref (and its pinned commit SHA) on
     * its own filesystem (#484) — mirrors /internal/git-base-ref's
     * `{ baseRef, sha }` shape. `resolveDefaultBaseRef` runs `git fetch
     * origin` first, hence the raised timeout — see the constant's own
     * comment. Never throws for a git-level failure: a non-repo cwd resolves
     * `{ baseRef: "HEAD", sha: null }`, the same last-resort fallback the
     * local path produces. `headSha`, when set, also asks whether that commit
     * contains the fetched tip (`contained`); an older agent omits it. With
     * `opts.merge` it asks instead whether it merges into the tip (`merge`);
     * with `opts.since` whether it sits on a newer base than that commit
     * (`advanced`). */
    baseRef(
      cwd: string,
      headSha?: string,
      opts: { merge?: boolean; since?: string } = {},
    ): Promise<{
      baseRef: string;
      sha: string | null;
      fetched?: boolean;
      /** Why the fetch failed; an older agent omits it. */
      fetchError?: string;
      contained?: boolean | null;
      merge?: BaseMergeCheck;
      advanced?: boolean | null;
    }> {
      const head = headSha === undefined ? "" : `&head=${encodeURIComponent(headSha)}`;
      const merge = opts.merge ? "&merge=1" : "";
      const since = opts.since ? `&since=${encodeURIComponent(opts.since)}` : "";
      return request(
        `/internal/git-base-ref${q(cwd)}${head}${merge}${since}`,
        undefined,
        GIT_BASE_REF_REQUEST_TIMEOUT_MS,
      );
    },

    /** Mirrors /internal/git-contained; it fetches origin first. An agent that
     * predates it answers 404. */
    commitContainment(cwd: string, sha: string): Promise<CommitContainment> {
      return request(
        `/internal/git-contained${q(cwd)}&sha=${encodeURIComponent(sha)}`,
        undefined,
        GIT_BASE_REF_REQUEST_TIMEOUT_MS,
      );
    },

    compareBranchToCommit(cwd: string, branch: string, sha: string): Promise<BranchHeadComparison> {
      return request(
        `/internal/git-compare-branch${q(cwd)}&branch=${encodeURIComponent(branch)}&sha=${encodeURIComponent(sha)}`,
        undefined,
        GIT_COMPARE_REQUEST_TIMEOUT_MS,
      );
    },

    /** An agent that predates `baseRef` ignores it and lists every commit. */
    inspectHeadDivergence(
      cwd: string,
      branch: string,
      sha: string,
      baseRef?: string,
    ): Promise<HeadDivergenceInfo> {
      const base = baseRef ? `&baseRef=${encodeURIComponent(baseRef)}` : "";
      return request(
        `/internal/git-head-divergence${q(cwd)}&branch=${encodeURIComponent(branch)}&sha=${encodeURIComponent(sha)}${base}`,
        undefined,
        GIT_INSPECT_DIVERGENCE_REQUEST_TIMEOUT_MS,
      );
    },

    reattachTaskBranch(cwd: string, branch: string): Promise<ReattachResult> {
      return request(
        "/internal/git-reattach-task-branch",
        jsonPost({ cwd, branch }),
        GIT_ADOPT_REMOTE_REQUEST_TIMEOUT_MS,
      );
    },

    /** #4379 — an agent that predates it answers 404. */
    checkTaskWorktree(worktreePath: string, projectCwd?: string): Promise<TaskWorktreeState> {
      const project =
        projectCwd === undefined ? "" : `&projectCwd=${encodeURIComponent(projectCwd)}`;
      return request(
        `/internal/git-task-worktree/check?worktreePath=${encodeURIComponent(worktreePath)}${project}`,
        undefined,
        GIT_ADOPT_REMOTE_REQUEST_TIMEOUT_MS,
      );
    },

    repairTaskWorktree(body: TaskWorktreeRepairRequest): Promise<TaskWorktreeRepair> {
      return request(
        "/internal/git-task-worktree/repair",
        jsonPost(body),
        GIT_TASK_WORKTREE_REPAIR_REQUEST_TIMEOUT_MS,
      );
    },

    adoptRemoteHead(
      cwd: string,
      branch: string,
      sha: string,
      baseRef?: string,
    ): Promise<AdoptRemoteHeadResult> {
      return request(
        "/internal/git-adopt-remote",
        jsonPost({ cwd, branch, sha, baseRef }),
        GIT_ADOPT_REMOTE_REQUEST_TIMEOUT_MS,
      );
    },

    /** Issue #2135 — mirrors /internal/git-worktree/tip-state (worktree-tip-state.ts's
     * readWorktreeTipState). An agent that predates it answers 404. `base`
     * is optional and unsent by the primary today (resolveHostWorktreeTipState
     * diffs against the agent's own default base, as the local rule does);
     * the route refuses a position such as `HEAD` or `@{0}` for it. */
    worktreeTipState(cwd: string, branch: string, base?: string): Promise<WorktreeTipState> {
      const baseParam = base === undefined ? "" : `&base=${encodeURIComponent(base)}`;
      return request(
        `/internal/git-worktree/tip-state${q(cwd)}&branch=${encodeURIComponent(branch)}${baseParam}`,
        undefined,
        GIT_COMPARE_REQUEST_TIMEOUT_MS,
      );
    },

    /** Pushes a task's branch to `origin` on this agent's own filesystem
     * (#484) — mirrors /internal/git-push's `PushResult` shape. `cwd` must be
     * the task's worktree path, not the bare project root — see that route's
     * own comment. The token crosses once, over this already-signed,
     * IP-pinned channel; never logged by this method or the route it calls. */
    pushBranch(
      cwd: string,
      branch: string,
      token: string,
      compared?: ComparedPush,
    ): Promise<PushResult> {
      return request(
        compared ? "/internal/git-push-compared" : "/internal/git-push",
        jsonPost({ cwd, branch, token, ...compared }),
        GIT_PUSH_REQUEST_TIMEOUT_MS,
      );
    },

    /** Clones `url` into the first PROJECTS_ROOTS entry of this agent's
     * filesystem as `<root>/<name>` — mirrors /internal/git-clone's
     * `CloneResult` shape. The optional read token crosses once, over this
     * already-signed, IP-pinned channel; never logged by this method or the
     * route it calls. */
    clone(url: string, name: string, token?: string): Promise<CloneResult> {
      return request(
        "/internal/git-clone",
        jsonPost({ url, name, ...(token ? { token } : {}) }),
        GIT_CLONE_REQUEST_TIMEOUT_MS,
      );
    },

    /** Salvages uncommitted work in `cwd` on this agent's own filesystem into
     * a single commit (#895) — mirrors /internal/git-commit-wip's `{cwd,
     * message?}` -> `CommitWipChangesResult` shape. See git-worktree.ts's
     * commitWipChanges doc comment for the staging/no-op/never-throws
     * contract this preserves over the wire. */
    commitWipChanges(
      cwd: string,
      message?: string,
      gitIdentity?: GitIdentity,
      unsigned?: boolean,
    ): Promise<CommitWipChangesResult> {
      return request(
        "/internal/git-commit-wip",
        jsonPost({ cwd, message, gitIdentity, unsigned }),
        GIT_COMMIT_WIP_REQUEST_TIMEOUT_MS,
      );
    },

    /** Resyncs a stale task worktree on this agent's filesystem — mirrors
     * /internal/git-resync-stale's `{cwd, branch}` -> `ResyncStaleWorktreeResult`.
     * See git-worktree.ts's resyncStaleWorktree for the safety condition. */
    resyncStaleWorktree(cwd: string, branch: string): Promise<ResyncStaleWorktreeResult> {
      return request(
        "/internal/git-resync-stale",
        jsonPost({ cwd, branch }),
        GIT_RESYNC_REQUEST_TIMEOUT_MS,
      );
    },

    /** Mirrors /internal/git-setup-worktree/retire. See
     * git-setup-worktree.ts's retireSetupWorktree. */
    retireSetupWorktree(
      cwd: string,
      worktreePath: string,
      branch: string,
      keep: boolean,
    ): Promise<RetireSetupWorktreeResult> {
      return request(
        "/internal/git-setup-worktree/retire",
        jsonPost({ cwd, worktreePath, branch, keep }),
        GIT_RESYNC_REQUEST_TIMEOUT_MS,
      );
    },

    /** Issue #3428 — makes `branch` exist locally in `cwd` on this agent's
     * checkout, fetching it from origin when needed — mirrors
     * /internal/git-ensure-branch's `{cwd, branch, fastForward?}` -> `{ok}`.
     * A fetch: the branch-op timeout, not the 5 s default. */
    async ensureBranch(
      cwd: string,
      branch: string,
      opts: { fastForward?: boolean } = {},
    ): Promise<boolean> {
      const result = await request<{ ok: boolean }>(
        "/internal/git-ensure-branch",
        jsonPost({ cwd, branch, fastForward: opts.fastForward === true }),
        GIT_ENSURE_BRANCH_REQUEST_TIMEOUT_MS,
      );
      return result.ok;
    },

    fetchForkPreviewBranch(cwd: string, prNumber: number): Promise<FetchForkPreviewBranchResult> {
      return request(
        "/internal/git-fetch-fork-preview-branch",
        jsonPost({ cwd, prNumber }),
        GIT_ENSURE_BRANCH_REQUEST_TIMEOUT_MS,
      );
    },

    /** Issue #3428 — clears a branch preview's leftover dock-preview worktree
     * on this agent's checkout — mirrors /internal/worktree-clear-stale's
     * `{cwd, path}` -> ClearStalePreviewWorktreeResult. A force-remove: its
     * timeout. */
    clearStalePreviewWorktree(
      cwd: string,
      worktreePath: string,
    ): Promise<ClearStalePreviewWorktreeResult> {
      return request(
        "/internal/worktree-clear-stale",
        jsonPost({ cwd, path: worktreePath }),
        GIT_FORCE_REMOVE_REQUEST_TIMEOUT_MS,
      );
    },

    /** Issue #4009 — exports a worktree's state as a raw `git bundle` from
     * this agent over its outbound channel (`GET /internal/git-worktree/export`). */
    exportWorktreeState(cwd: string): Promise<ExportWorktreeStateResult> {
      if (!hostId || !requestTransport) {
        throw new Error("GitClient requires hostId and requestTransport for exportWorktreeState");
      }
      return exportWorktreeStateOverChannel(hostId, requestTransport(), cwd);
    },

    /** Issue #4009 — imports a worktree state `git bundle` onto this agent
     * over its outbound channel (`POST /internal/git-worktree/import`). */
    importWorktreeState(opts: ImportWorktreeStateOptions): Promise<ImportWorktreeStateResult> {
      if (!hostId || !requestTransport) {
        throw new Error("GitClient requires hostId and requestTransport for importWorktreeState");
      }
      return trackHostRequest(hostId, "POST", "/internal/git-worktree/import", undefined, () =>
        importWorktreeStateOverChannel(hostId, requestTransport(), opts),
      );
    },
  };
}

export type GitClient = ReturnType<typeof createGitClient>;

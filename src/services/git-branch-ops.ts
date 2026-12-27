import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { longPathArgs } from "./git-env.js";
import { isLinearRange, readEmptyRebase, type EmptyRebase } from "./git-rebase-empty.js";
import { isLockError, runGitResult, type GitResult } from "./git-run.js";
import { isPlainBranchName, listWorktrees, resolveDefaultBaseRefNoFetch } from "./git-refs.js";
import { runGitPull } from "./git-pull.js";
import {
  removeFailedAdd,
  runWorktreeAdd,
  WORKTREE_ADD_TIMEOUT_MESSAGE,
} from "./git-worktree-failed-add.js";
import {
  BRANCH_OP_FETCH_TIMEOUT_MS,
  BRANCH_OP_GIT_TIMEOUT_MS,
  GENERATED_SCAN_BUDGET_MS,
  WORKTREE_REBASE_TIMEOUT_MS,
} from "./git-worktree-timeouts.js";
import { isGitRepo } from "./git-status.js";
import type { GitBranchOpReason, GitBranchOpResult, GitPullResult } from "../shared/types.js";

export type { GitBranchOpReason, GitBranchOpResult };

// Branch checkout / create / rebase from the Git view (issue #1672) — the
// mutating siblings of git-pull.ts, and the same posture: every one of them
// refuses on a dirty tree (untracked files included, unlike Pull) rather than
// carrying, stashing or discarding the user's changes, and a rebase that stops
// on a conflict is aborted so the checkout is left exactly as it was. Never
// throws.
//
// Kept DB-less, like git-branch-delete.ts, so it runs unchanged on a remote
// agent (/internal/git-checkout, …). The "an active session works in this
// checkout" guard needs the sessions table, so it lives one layer up, in
// routes/projects.ts — which is also why `sessions-active` and `busy` are
// reasons this file never returns.

const DETAIL_MAX = 300;

/** Runs `git -C <cwd> <args>` within `timeoutMs` (a fetch or a rebase gets longer). */
function runGit(
  cwd: string,
  args: string[],
  timeoutMs = BRANCH_OP_GIT_TIMEOUT_MS,
): Promise<GitResult> {
  return runGitResult({ cwd, args, timeoutMs });
}

function failed(res: GitResult, fallback: string): GitBranchOpResult {
  const trimmed = res.stderr.trim();
  return { ok: false, reason: "failed", detail: trimmed ? trimmed.slice(0, DETAIL_MAX) : fallback };
}

interface CheckoutState {
  branch: string | null;
  unborn: boolean;
  upstream: string | null;
  clean: boolean;
}

async function readState(cwd: string): Promise<CheckoutState | GitBranchOpResult> {
  const res = await runGit(cwd, ["status", "--porcelain=v2", "--branch"]);
  if (res.code !== 0) return failed(res, "Failed to inspect git status");
  const state: CheckoutState = { branch: null, unborn: false, upstream: null, clean: true };
  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("# branch.oid (initial)")) state.unborn = true;
    else if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length);
      state.branch = head === "(detached)" ? null : head;
    } else if (line.startsWith("# branch.upstream ")) {
      state.upstream = line.slice("# branch.upstream ".length);
    } else if (/^[12u?] /.test(line)) state.clean = false;
  }
  return state;
}

function isResult(value: CheckoutState | GitBranchOpResult): value is GitBranchOpResult {
  return "ok" in value;
}

const DIRTY: GitBranchOpResult = {
  ok: false,
  reason: "dirty-tree",
  detail: "The checkout has uncommitted changes",
};

/** True while a rebase, merge, cherry-pick or revert is stopped mid-way.
 * A rebase is asked of git itself, not REBASE_HEAD: one paused at an
 * `edit`/`break` step, or killed, has no REBASE_HEAD. `rebase
 * --show-current-patch` dies (128, "No rebase in progress?") only when no
 * rebase of either backend is under way; it exits 0 with a stopped patch
 * and 1 without one. */
export async function operationInProgress(cwd: string): Promise<boolean> {
  const rebase = await runGit(cwd, ["rebase", "--show-current-patch"]);
  if (rebase.code === 0 || rebase.code === 1) return true;
  for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    const res = await runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    if (res.code === 0) return true;
  }
  return false;
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  const res = await runGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return res.code === 0;
}

/** The worktree (other than `cwd`'s own) that has `branch` checked out. */
async function checkedOutElsewhere(cwd: string, branch: string): Promise<string | null> {
  const worktrees = await listWorktrees(cwd);
  const self = path.resolve(cwd);
  const holder = worktrees?.find((w) => w.branch === branch && path.resolve(w.path) !== self);
  return holder?.path ?? null;
}

/** A ref NAME, not revision syntax: on top of isPlainBranchName, no reflog
 * (`@{…}`) or peel (`^{…}`) braces, and no bare `@`/`HEAD`, which name a
 * position rather than a branch. Each value is still a single argv entry. */
export function isRefName(name: string): boolean {
  return isPlainBranchName(name) && !/[{}]/.test(name) && name !== "@" && name !== "HEAD";
}

/**
 * Switches the checkout at `cwd` to `branch`. A branch that exists only as
 * `origin/<branch>` is created tracking it (`git switch`'s own guess). Refuses
 * on a dirty tree, a stopped rebase/merge, or a branch another worktree holds.
 */
export async function checkoutBranch(cwd: string, branch: string): Promise<GitBranchOpResult> {
  if (!isGitRepo(cwd)) return { ok: false, reason: "not-a-repo" };
  if (!isRefName(branch)) return { ok: false, reason: "invalid-name" };

  const state = await readState(cwd);
  if (isResult(state)) return state;
  if (state.branch === branch) return { ok: false, reason: "already-current" };
  // Before the dirty check: a stopped merge/rebase is the more specific
  // (and more useful) answer for a tree that is also dirty because of it.
  if (await operationInProgress(cwd)) return { ok: false, reason: "operation-in-progress" };
  if (!state.clean) return DIRTY;

  const local = await refExists(cwd, `refs/heads/${branch}`);
  if (!local && !(await refExists(cwd, `refs/remotes/origin/${branch}`))) {
    return { ok: false, reason: "no-such-branch" };
  }
  if (local) {
    const holder = await checkedOutElsewhere(cwd, branch);
    if (holder) return { ok: false, reason: "checked-out", detail: holder };
  }

  const res = await runGit(cwd, ["switch", branch]);
  return res.code === 0 ? { ok: true } : failed(res, "git switch failed");
}

/**
 * Creates `name` from `from` (a branch or remote-tracking ref), without an
 * upstream — a branch cut from `origin/main` must not end up tracking it, or
 * a later push/pull targets main. `checkout` switches to it, which is the
 * only part that touches the working tree, so only then is a dirty tree a
 * refusal.
 */
export async function createBranch(
  cwd: string,
  name: string,
  from: string,
  opts: { checkout?: boolean } = {},
): Promise<GitBranchOpResult> {
  if (!isGitRepo(cwd)) return { ok: false, reason: "not-a-repo" };
  if (!isRefName(name)) return { ok: false, reason: "invalid-name" };
  // A start point is a ref name, never revision syntax: the same validator
  // keeps `HEAD~3`, `main@{1}`, `-flag` and globs out of the argv.
  if (!isRefName(from)) return { ok: false, reason: "invalid-name", detail: from };

  const format = await runGit(cwd, ["check-ref-format", "--branch", name]);
  if (format.code !== 0) return { ok: false, reason: "invalid-name" };
  if (await refExists(cwd, `refs/heads/${name}`)) return { ok: false, reason: "already-exists" };
  if (!(await refExists(cwd, from))) return { ok: false, reason: "no-such-ref", detail: from };

  if (opts.checkout) {
    const state = await readState(cwd);
    if (isResult(state)) return state;
    if (await operationInProgress(cwd)) return { ok: false, reason: "operation-in-progress" };
    if (!state.clean) return DIRTY;
    const res = await runGit(cwd, ["switch", "--no-track", "-c", name, from]);
    return res.code === 0 ? { ok: true } : failed(res, "git switch -c failed");
  }

  const res = await runGit(cwd, ["branch", "--no-track", name, from]);
  return res.code === 0 ? { ok: true } : failed(res, "git branch failed");
}

/**
 * Rebases the checked-out branch onto `onto` — by default its upstream, and
 * `origin/<default>` when it has none. Fetches first (best-effort, like the
 * Pull button) so the target is current. A rebase that stops on a conflict
 * is aborted, and the conflicting files come back with the refusal: the
 * checkout is never left mid-rebase.
 */
export async function rebaseBranch(cwd: string, onto?: string): Promise<GitBranchOpResult> {
  if (!isGitRepo(cwd)) return { ok: false, reason: "not-a-repo" };
  if (onto !== undefined && !isRefName(onto)) {
    return { ok: false, reason: "invalid-name", detail: onto };
  }

  const state = await readState(cwd);
  if (isResult(state)) return state;
  // First: a stopped merge/rebase is the more specific (and more useful)
  // answer for a tree that is also dirty, or detached, because of it.
  if (await operationInProgress(cwd)) return { ok: false, reason: "operation-in-progress" };
  if (state.unborn) return { ok: false, reason: "unborn-head" };
  if (state.branch === null) return { ok: false, reason: "detached-head" };
  if (!state.clean) return DIRTY;

  // A failed fetch (offline, no remote) rebases onto what the clone has.
  await runGit(cwd, ["fetch", "--quiet", "--prune"], BRANCH_OP_FETCH_TIMEOUT_MS);

  // An upstream whose remote branch is gone (deleted after its merge, and
  // just pruned by the fetch above) is still configured: fall through to
  // the default branch rather than refusing on a ref that no longer exists.
  let target = onto ?? state.upstream;
  if (!onto && target && !(await refExists(cwd, target))) target = null;
  if (!target) {
    const base = await resolveDefaultBaseRefNoFetch(cwd);
    target = base === "HEAD" ? null : base;
  }
  if (!target) return { ok: false, reason: "no-base" };
  if (!(await refExists(cwd, target))) return { ok: false, reason: "no-such-ref", detail: target };

  // The remote task branch may carry commits this checkout lacks (a push from
  // another host, a fix a human added). Replay the local commits onto that head
  // first, so the force-with-lease push that follows does not drop them and the
  // heads are never left diverged. A rebase, never a merge.
  const remoteHead = `origin/${state.branch}`;
  let movedOntoRemote = false;
  if (target !== remoteHead && (await refExists(cwd, `refs/remotes/${remoteHead}`))) {
    const remoteMerged = await runGit(cwd, ["merge-base", "--is-ancestor", remoteHead, "HEAD"]);
    if (remoteMerged.code !== 0) {
      const onRemote = await rebaseOnto(cwd, remoteHead);
      if (!onRemote.ok) return onRemote;
      movedOntoRemote = true;
    }
  }
  const upToDate = await runGit(cwd, ["merge-base", "--is-ancestor", target, "HEAD"]);
  if (upToDate.code === 0) {
    return movedOntoRemote
      ? { ok: true, detail: target }
      : { ok: true, reason: "already-up-to-date", detail: target };
  }
  const onTarget = await rebaseOnto(cwd, target);
  return onTarget.ok ? { ok: true, detail: target } : onTarget;
}

export interface RebaseRemoteBranchResult extends GitBranchOpResult {
  /** Detached HEAD SHA produced by the rebase (set when ok && reason !== "already-up-to-date"). */
  headSha?: string;
  /** Fetched `origin/<branch>` SHA that was rebased, for a compared force-with-lease push. */
  remoteHeadSha?: string;
  /** The rebased head changes nothing on its base. Absent otherwise, and from a
   * host agent too old to report it. */
  empty?: EmptyRebase;
  /** The rebased range held no merge commit. */
  linear?: boolean;
}

/**
 * Rebases `origin/<branch>` onto `origin/<onto>` inside a temporary detached
 * worktree under `os.tmpdir()` and returns the resulting commit SHA plus the
 * original remote head SHA. Never requires `<branch>` to be free of local
 * checkouts and never touches any existing worktree (even a dirty/untracked
 * one left behind by a worker).
 */
export async function rebaseRemoteBranch(
  cwd: string,
  branch: string,
  onto: string,
): Promise<RebaseRemoteBranchResult> {
  if (!isGitRepo(cwd)) return { ok: false, reason: "not-a-repo" };
  if (!isRefName(branch)) return { ok: false, reason: "invalid-name", detail: branch };
  if (!isRefName(onto)) return { ok: false, reason: "invalid-name", detail: onto };

  const remoteBranchRef = `refs/remotes/origin/${branch}`;
  const remoteOntoRef = `refs/remotes/origin/${onto}`;
  const fetched = await runGit(
    cwd,
    [
      "fetch",
      "--quiet",
      "origin",
      `+refs/heads/${branch}:${remoteBranchRef}`,
      `+refs/heads/${onto}:${remoteOntoRef}`,
    ],
    BRANCH_OP_FETCH_TIMEOUT_MS,
  );
  if (fetched.code !== 0) return failed(fetched, "git fetch origin failed");

  const remoteHeadRes = await runGit(cwd, ["rev-parse", "--verify", "--quiet", remoteBranchRef]);
  const remoteHeadSha = remoteHeadRes.stdout.trim();
  if (remoteHeadRes.code !== 0 || !remoteHeadSha) {
    return { ok: false, reason: "no-such-ref", detail: `origin/${branch}` };
  }

  const upToDate = await runGit(cwd, ["merge-base", "--is-ancestor", remoteOntoRef, remoteHeadSha]);
  if (upToDate.code === 0) {
    return { ok: true, reason: "already-up-to-date", detail: onto };
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mullion-rebase-"));
  try {
    const added = await runWorktreeAdd(cwd, [
      ...longPathArgs(),
      "worktree",
      "add",
      "--detach",
      "--quiet",
      tmpDir,
      remoteHeadSha,
    ]);
    if (added.timedOut) {
      await removeFailedAdd(cwd, {
        baseDir: os.tmpdir(),
        worktreePath: tmpDir,
        branch: null,
        baseSha: null,
      });
      return { ok: false, reason: "failed", detail: WORKTREE_ADD_TIMEOUT_MESSAGE };
    }
    if (added.code !== 0) return failed(added, "git worktree add --detach failed");

    // Pinned, so the comparison below is against what was rebased onto.
    const ontoRes = await runGit(cwd, ["rev-parse", "--verify", "--quiet", remoteOntoRef]);
    const ontoSha = ontoRes.code === 0 ? ontoRes.stdout.trim() : "";

    const rebased = await rebaseOnto(tmpDir, ontoSha || remoteOntoRef);
    if (!rebased.ok) {
      return rebased.reason === "conflicts" ? { ...rebased, detail: remoteOntoRef } : rebased;
    }

    const newHeadRes = await runGit(tmpDir, ["rev-parse", "HEAD"]);
    const headSha = newHeadRes.stdout.trim();
    if (newHeadRes.code !== 0 || !headSha) {
      return failed(newHeadRes, "git rev-parse HEAD failed after rebase");
    }
    const shas = { ontoSha, fromSha: remoteHeadSha, headSha };
    const empty = ontoSha ? await readEmptyRebase(tmpDir, shas) : null;
    return {
      ok: true,
      detail: onto,
      headSha,
      remoteHeadSha,
      linear: ontoSha !== "" && (await isLinearRange(tmpDir, ontoSha, remoteHeadSha)),
      ...(empty ? { empty } : {}),
    };
  } finally {
    await runGit(cwd, ["worktree", "remove", "--force", tmpDir]);
    // Not rmSync: a large checkout left here must not block the event loop.
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * Which of the conflicted `paths` are generated output: a file whose head
 * contains "Code generated" (Go's `// Code generated ... DO NOT EDIT.` and the
 * same convention elsewhere), read from the checked-in version since the
 * aborted rebase left no conflict markers behind. A text merge of those cannot
 * succeed: the source is resolved and the file regenerated. Best-effort: no
 * read starts after GENERATED_SCAN_BUDGET_MS, so later files go unmarked.
 */
async function generatedPaths(cwd: string, paths: string[], onto: string): Promise<string[]> {
  const found: string[] = [];
  const deadline = performance.now() + GENERATED_SCAN_BUDGET_MS;
  for (const file of paths) {
    // Either side may have deleted the file (a delete/modify conflict), so
    // look at the branch's copy and the rebase target's.
    for (const rev of ["HEAD", onto]) {
      if (performance.now() >= deadline) return found;
      const blob = await runGit(cwd, ["show", `${rev}:${file}`]);
      if (blob.code === 0 && blob.stdout.includes("Code generated")) {
        found.push(file);
        break;
      }
    }
  }
  return found;
}

/**
 * One `git rebase <onto>`: a conflict (or any other stop) is aborted so the
 * checkout is never left mid-rebase, and the conflicting files come back with
 * the refusal.
 */
async function rebaseOnto(cwd: string, onto: string): Promise<GitBranchOpResult> {
  // `core.editor=true`: a rebase that wants a message (it never should
  // non-interactively) must not hang on an editor the host cannot show.
  const res = await runGit(
    cwd,
    ["-c", "core.editor=true", "rebase", onto],
    WORKTREE_REBASE_TIMEOUT_MS,
  );
  if (res.code === 0) return { ok: true, detail: onto };

  const conflicted = await runGit(cwd, ["diff", "--name-only", "--diff-filter=U"]);
  const conflicts = conflicted.stdout.split("\n").filter((f) => f.length > 0);
  // Whatever stopped it — a conflict or anything else — the rebase is
  // undone, so the checkout is back on its original commit.
  const aborted = await runGit(cwd, ["rebase", "--abort"]);
  if (aborted.code !== 0 && (await operationInProgress(cwd))) {
    return failed(aborted, "git rebase --abort failed — the checkout is mid-rebase");
  }
  if (conflicts.length > 0) {
    const listed = conflicts.slice(0, 50);
    const generated = await generatedPaths(cwd, listed, onto);
    return {
      ok: false,
      reason: "conflicts",
      detail: onto,
      conflicts: listed,
      ...(generated.length > 0 ? { generated } : {}),
    };
  }
  return failed(res, "git rebase failed");
}

/** Where `branch` is checked out, by `git worktree list` — the main checkout
 * included. `null` when the list could not be read (fail closed: a caller
 * must not take that for "checked out nowhere"). */
export async function branchCheckoutPath(
  cwd: string,
  branch: string,
): Promise<{ path: string | null } | null> {
  const worktrees = await listWorktrees(cwd);
  if (worktrees === null) return null;
  return { path: worktrees.find((w) => w.branch === branch)?.path ?? null };
}

/** runGitPull's answer, in this file's result shape. */
function fromPullResult(res: GitPullResult, upstream: string | null): GitBranchOpResult {
  if (res.pulled) {
    return res.reason === "already-up-to-date"
      ? { ok: true, reason: "already-up-to-date", ...(upstream ? { detail: upstream } : {}) }
      : { ok: true };
  }
  switch (res.reason) {
    case "not-a-repo":
    case "unborn-head":
    case "detached-head":
    case "dirty-tree":
    case "no-upstream":
    case "not-fast-forward":
    case "busy":
      return { ok: false, reason: res.reason, detail: res.detail };
    case "stale-lock":
      return {
        ok: false,
        reason: "failed",
        detail: `A leftover git lock file blocks the update: ${res.detail ?? "unknown"}`,
      };
    default:
      return { ok: false, reason: "failed", detail: res.detail };
  }
}

/**
 * Issue #3068 — fast-forwards one local branch to its upstream, wherever it
 * is (the project checkout at `cwd`, a linked worktree, or nowhere). Never
 * merges, rebases or forces: a diverged branch is `not-fast-forward`.
 *
 * - Checked out in a worktree (the main checkout included): `git merge
 *   --ff-only @{u}` there after a fetch (runGitPull, whose `dirty-tree` rules
 *   apply: unrelated untracked files are kept), refused on a stopped
 *   merge/rebase — that checkout's HEAD must still be `branch`.
 * - Checked out nowhere: only the ref moves, never a working tree. The
 *   remote is fetched, the upstream must contain the branch tip, and the ref
 *   is advanced with a local `git fetch . <upstream>:refs/heads/<branch>`.
 *   That fetch has no `+`, `--force` or `--update-head-ok`, so git itself
 *   refuses a non-fast-forward and a branch checked out in any worktree
 *   (including one that is mid-rebase, which `worktree list` shows as
 *   detached); `--no-prune` keeps a `fetch.prune` setting from deleting the
 *   local branch.
 *
 * `expectedWorktree` is what the caller saw when it chose its session guard
 * (`null`: checked out nowhere). If git now says otherwise, nothing runs —
 * the caller guarded a different checkout from the one that would change.
 * It is compared only, never used as a directory to run git in.
 */
export async function pullBranch(
  cwd: string,
  branch: string,
  expectedWorktree?: string | null,
): Promise<GitBranchOpResult> {
  if (!isGitRepo(cwd)) return { ok: false, reason: "not-a-repo" };
  if (!isRefName(branch)) return { ok: false, reason: "invalid-name" };
  if (!(await refExists(cwd, `refs/heads/${branch}`)))
    return { ok: false, reason: "no-such-branch" };

  const holder = await branchCheckoutPath(cwd, branch);
  if (holder === null) return { ok: false, reason: "failed", detail: "Could not list worktrees" };
  if (expectedWorktree !== undefined) {
    const expected = expectedWorktree === null ? null : path.resolve(expectedWorktree);
    const actual = holder.path === null ? null : path.resolve(holder.path);
    if (expected !== actual) {
      return {
        ok: false,
        reason: "failed",
        detail: "The branch's checkout changed while the update was starting — try again",
      };
    }
  }

  if (holder.path !== null) return pullInWorktree(holder.path, branch);
  return fastForwardRef(cwd, branch);
}

async function pullInWorktree(worktree: string, branch: string): Promise<GitBranchOpResult> {
  if (!isGitRepo(worktree)) return { ok: false, reason: "not-a-repo", detail: worktree };
  const state = await readState(worktree);
  if (isResult(state)) return state;
  if (await operationInProgress(worktree)) {
    return { ok: false, reason: "operation-in-progress", detail: worktree };
  }
  // runGitPull pulls whatever is checked out there: it must still be `branch`.
  if (state.branch !== branch) {
    return {
      ok: false,
      reason: "failed",
      detail: "The branch's checkout changed while the update was starting — try again",
    };
  }
  return fromPullResult(await runGitPull(worktree), state.upstream);
}

const UPSTREAM_FORMAT = "%(upstream)%00%(upstream:short)";

async function fastForwardRef(cwd: string, branch: string): Promise<GitBranchOpResult> {
  const local = `refs/heads/${branch}`;
  const upstreamRes = await runGit(cwd, ["for-each-ref", `--format=${UPSTREAM_FORMAT}`, local]);
  if (upstreamRes.code !== 0) return failed(upstreamRes, "Failed to read the branch's upstream");
  const [upstreamRef = "", upstreamShort = ""] = upstreamRes.stdout.trim().split("\0");
  if (!upstreamRef) {
    return { ok: false, reason: "no-upstream", detail: "No upstream tracking branch configured" };
  }

  // The remote the branch tracks, never an assumed `origin`. A local
  // upstream (`branch.<name>.remote = .`) needs no fetch.
  const remoteRes = await runGit(cwd, ["config", "--get", `branch.${branch}.remote`]);
  const remote = remoteRes.code === 0 ? remoteRes.stdout.trim() : "";
  if (remote && remote !== "." && !remote.startsWith("-")) {
    const fetched = await runGit(
      cwd,
      ["fetch", "--quiet", "--prune", remote],
      BRANCH_OP_FETCH_TIMEOUT_MS,
    );
    if (fetched.code !== 0) {
      if (isLockError(fetched.stderr)) return BUSY;
      return failed(fetched, "git fetch failed");
    }
  }

  if (!(await refExists(cwd, upstreamRef))) {
    return {
      ok: false,
      reason: "no-upstream",
      detail: `The upstream ${upstreamShort || upstreamRef} no longer exists`,
    };
  }
  const upToDate = await runGit(cwd, ["merge-base", "--is-ancestor", upstreamRef, local]);
  if (upToDate.code === 0) {
    return { ok: true, reason: "already-up-to-date", detail: upstreamShort || upstreamRef };
  }
  const canFastForward = await runGit(cwd, ["merge-base", "--is-ancestor", local, upstreamRef]);
  if (canFastForward.code !== 0) {
    return { ok: false, reason: "not-fast-forward", detail: "Branch has diverged from upstream" };
  }

  const res = await runGit(cwd, [
    "fetch",
    "--quiet",
    "--no-prune",
    "--no-tags",
    ".",
    `${upstreamRef}:${local}`,
  ]);
  if (res.code === 0) return { ok: true, detail: upstreamShort || upstreamRef };
  const stderr = res.stderr;
  const holder = /refusing to fetch into branch '[^']*' checked out at '([^']*)'/.exec(stderr);
  if (holder) return { ok: false, reason: "checked-out", detail: holder[1] };
  if (/non-fast-forward|\[rejected\]/i.test(stderr)) {
    return { ok: false, reason: "not-fast-forward", detail: "Branch has diverged from upstream" };
  }
  if (isLockError(stderr)) return BUSY;
  return failed(res, "git fetch failed");
}

const BUSY: GitBranchOpResult = {
  ok: false,
  reason: "busy",
  detail: "Another git process is using this repository",
};

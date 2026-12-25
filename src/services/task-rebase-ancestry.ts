// Whether a rebase worker's push contained the default branch tip, recorded
// at push time so a later main move can still refund the attempt (#4030).
// The consumer is settleRapidRebaseExit. Fail open: a fetch or ancestry
// check that cannot run records null, never true.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV } from "./git-env.js";
import { isPlainBranchName, resolveCommitSha, resolveDefaultBaseRefWithFetch } from "./git-refs.js";
import { runGit } from "./git-run.js";
import { viaRemote, resolveHostWorktreeTipState } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { isSafeAbsolutePath } from "./safe-path.js";

type TaskRow = typeof tasks.$inferSelect;

const ANCESTRY_TIMEOUT_MS = 10_000;
/** Full SHA-1 or SHA-256. Abbreviations are not an ancestry answer. */
const FULL_COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function isFullCommitSha(sha: string): boolean {
  return FULL_COMMIT_SHA.test(sha);
}

/**
 * True when `ancestor` is contained in `descendant` (`merge-base --is-ancestor`).
 * Null when git cannot say: a non-zero exit other than 1, a timeout, or a
 * spawn failure. Exit 1 is a real "does not contain", not a failure.
 */
async function commitContains(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean | null> {
  if (!isSafeAbsolutePath(cwd) || !isFullCommitSha(ancestor) || !isFullCommitSha(descendant)) {
    return null;
  }
  const out = await runGit({
    cwd,
    // Same parent-discovery block as isAncestorOf, plus strict history so a
    // replace ref or graft cannot make a non-ancestor look contained.
    args: ["--git-dir=.git", "merge-base", "--is-ancestor", ancestor, descendant],
    globalArgs: GIT_STRICT_HISTORY,
    extraEnv: GIT_STRICT_HISTORY_ENV,
    timeoutMs: ANCESTRY_TIMEOUT_MS,
    capture: "stdout",
  });
  if (out.spawnError || out.timedOut || out.code === null) return null;
  if (out.code === 0) return true;
  if (out.code === 1) return false;
  return null;
}

/**
 * Whether `headSha` contains the default-branch tip `base` names. The caller
 * has already fetched. Null when the fetch failed, the base did not resolve
 * to a real remote tip, or the ancestry check cannot run.
 */
export async function headContainsFetchedBase(
  cwd: string,
  headSha: string,
  base: { ref: string; fetched: boolean },
): Promise<boolean | null> {
  if (!base.fetched || base.ref === "HEAD") return null;
  const baseSha = await resolveCommitSha(cwd, base.ref);
  if (!baseSha) return null;
  return commitContains(cwd, baseSha.toLowerCase(), headSha.toLowerCase());
}

/**
 * Fetch the default branch in `cwd`, then whether `headSha` contains its tip.
 * Null on any failure (not a repo, fetch failed, base unresolved, ancestry
 * could not run) — never true from a stale local ref.
 */
export async function fetchedHeadContainsBaseTip(
  cwd: string,
  headSha: string,
): Promise<boolean | null> {
  if (!isSafeAbsolutePath(cwd)) return null;
  const base = await resolveDefaultBaseRefWithFetch(cwd);
  return headContainsFetchedBase(cwd, headSha, base);
}

/** A start head may be the porcelain status's abbreviated hash. */
const COMMIT_HASH = /^[0-9a-f]{4,64}$/i;

async function mergeBase(cwd: string, a: string, b: string): Promise<string | null> {
  const out = await runGit({
    cwd,
    args: ["--git-dir=.git", "merge-base", a, b],
    globalArgs: GIT_STRICT_HISTORY,
    extraEnv: GIT_STRICT_HISTORY_ENV,
    timeoutMs: ANCESTRY_TIMEOUT_MS,
    capture: "stdout",
  });
  if (out.spawnError || out.timedOut || out.code !== 0) return null;
  return out.stdout.trim().toLowerCase();
}

/**
 * Whether `headSha` sits on a newer base than `startSha` did (#4353): its
 * merge base with the default-branch tip is a strict descendant of
 * `startSha`'s. The caller has already fetched. Null when git cannot say.
 */
export async function fetchedBaseAdvanced(
  cwd: string,
  startSha: string,
  headSha: string,
  base: { ref: string; fetched: boolean },
): Promise<boolean | null> {
  if (!isSafeAbsolutePath(cwd) || !base.fetched || base.ref === "HEAD") return null;
  if (!COMMIT_HASH.test(startSha) || !COMMIT_HASH.test(headSha)) return null;
  const [baseSha, start, head] = await Promise.all(
    [base.ref, startSha, headSha].map((ref) => resolveCommitSha(cwd, ref)),
  );
  if (!baseSha || !start || !head) return null;
  const before = await mergeBase(cwd, start, baseSha);
  const after = await mergeBase(cwd, head, baseSha);
  if (!before || !after) return null;
  if (before === after) return false;
  return commitContains(cwd, before, after);
}

/** `fetchedBaseAdvanced` on the worker's host, after a fetch of the base there. */
export async function baseAdvancedOnHost(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  startSha: string,
  headSha: string,
): Promise<boolean | null> {
  if (hostId === LOCAL_HOST_ID) {
    if (!isSafeAbsolutePath(cwd)) return null;
    const base = await resolveDefaultBaseRefWithFetch(cwd);
    return fetchedBaseAdvanced(cwd, startSha, headSha, base);
  }
  const res = await viaRemote(
    app,
    hostId,
    (client) => client.git.baseRef(cwd, headSha, { since: startSha }),
    "git",
  );
  // An older agent answers without `advanced`.
  return res.ok && typeof res.value.advanced === "boolean" ? res.value.advanced : null;
}

/** The branch tip on the worker's host, or null when it cannot be read. */
export async function readBranchTip(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
): Promise<string | null> {
  if (!isPlainBranchName(branch)) return null;
  if (hostId === LOCAL_HOST_ID) return resolveCommitSha(cwd, `refs/heads/${branch}`);
  const tip = await resolveHostWorktreeTipState(app, hostId, cwd, branch);
  if (!tip.ok) return null;
  return tip.value.branchSha;
}

/**
 * Fetch the base on `hostId`, then whether the branch tip contains it.
 * Null when the host, the fetch, or the ancestry check cannot answer.
 */
async function headContainedBaseTipOnHost(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  branch: string,
): Promise<boolean | null> {
  const headSha = await readBranchTip(app, hostId, cwd, branch);
  if (!headSha || !isFullCommitSha(headSha.toLowerCase())) return null;
  const sha = headSha.toLowerCase();
  if (hostId === LOCAL_HOST_ID) return fetchedHeadContainsBaseTip(cwd, sha);
  const res = await viaRemote(app, hostId, (client) => client.git.baseRef(cwd, sha), "git");
  if (!res.ok || res.value.fetched === false) return null;
  return typeof res.value.contained === "boolean" ? res.value.contained : null;
}

/**
 * Record, on an unjudged rebase attempt, whether the branch just pushed
 * contained the default branch tip. No-op without an attempt on record
 * (`rebaseSpawnHeadSha` null). A record kept for an unpushed rebase (#4260) can
 * take the fact from a later push; only an attempt with `rebaseStartedAt` set
 * is judged, and the next spawn resets the fact.
 * Never throws; a failure records null.
 */
export async function recordRebasePushAncestry(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
): Promise<void> {
  if (task.rebaseSpawnHeadSha === null) return;
  let contained: boolean | null = null;
  try {
    if (task.worktreePath && task.branchName) {
      contained = await headContainedBaseTipOnHost(app, hostId, task.worktreePath, task.branchName);
    }
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task rebase: could not check whether the pushed head contained the base tip — recording unknown",
    );
    contained = null;
  }
  app.db
    .update(tasks)
    .set({ rebasePushContainedBaseTip: contained })
    .where(eq(tasks.id, task.id))
    .run();
  task.rebasePushContainedBaseTip = contained;
  app.log.info(
    { taskId: task.id, contained },
    "task rebase: recorded whether the pushed head contained the base tip",
  );
}

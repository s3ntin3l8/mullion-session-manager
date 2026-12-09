import { spawn as spawnChild, spawnSync } from "node:child_process";
import path from "node:path";
import { GIT_NO_AUTO_GC, GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV, gitEnv } from "./git-env.js";
import { isAncestorOf, isPlainBranchName, resolveCommitSha, resolveTreeSha } from "./git-refs.js";
import { isGitRepo } from "./git-status.js";
import { GIT_KILL_ESCALATION_MS, runGitStdout } from "./git-run.js";
// GitDiffStats now physically lives in src/shared/types.ts (hand-mirrored
// 1:1 on the frontend — see frontend/src/api.ts's own re-export).
// Re-exported below so every existing backend importer of this module keeps
// working unchanged.
import type { GitDiffStats } from "../shared/types.js";

export type { GitDiffStats };

// Diff stats (issue #202, greenfield) — a session's own "how much has
// changed here" number, distinct from git-status.ts's per-file list: this
// runs `git diff HEAD --numstat`, which folds staged and unstaged changes
// against the last commit into one files-changed + insertions/deletions
// count, the same shape a GitHub PR's own "+123 -45" summary shows. Same
// conventions as git-status.ts throughout: `spawn` with an argv array
// (never a shell string), `gitEnv()` on every invocation (the #205 env-leak
// rule), stdout captured on `'close'` (not `'exit'` — see git-status.ts's
// own comment on that race), best-effort and never throws, 5s in-memory
// cache keyed by cwd.
//
// Deliberately scoped to tracked changes only (what `git diff` itself
// covers) — untracked ("?") files are already surfaced via git-status.ts's
// own per-file list; duplicating that count into insertions/deletions here
// would require reading and line-counting each untracked file's full
// contents, a much heavier operation for a number this feature only ever
// uses as a rough "how much has changed" glance.

const GIT_TIMEOUT_MS = 5_000;

/** Runs `git -C <cwd> diff [baseRef]...HEAD --numstat`. When `baseRef` is provided, diffs the branch's work vs that base
 * (e.g. `origin/main`) instead of vs HEAD alone (uncommitted changes only).
 * Resolves `null` on any non-zero exit (including the common "unborn HEAD"
 * case — a repo with no commits yet has nothing to diff against), spawn
 * error, or timeout — "git failed" and "nothing to diff" are both just
 * "nothing to show" here, same posture as git-status.ts's runGitStatus. */
function runGitDiffNumstat(
  cwd: string,
  baseRef?: string,
  flags: string[] = ["--numstat"],
  // `fresh` callers gate a push on this listing: also ignore the
  // commit-graph file, which can steer the merge-base of `base...HEAD`.
  // Not for the sidebar poll, where the graph is a real speed-up.
  strict = false,
): Promise<string | null> {
  const args = baseRef ? ["diff", `${baseRef}...HEAD`, ...flags] : ["diff", "HEAD", ...flags];
  // Replace refs and grafts off: both let a local `.git` substitute objects,
  // so the diff would describe content the push does not send — and the
  // workflow-change gate (task-workflow-gate.ts) reads its "no workflow
  // edits" verdict from this listing.
  return runGitStdout({
    cwd,
    args,
    globalArgs: strict ? GIT_STRICT_HISTORY : [],
    timeoutMs: GIT_TIMEOUT_MS,
    capture: "stdout",
    extraEnv: GIT_STRICT_HISTORY_ENV,
  });
}

// `--numstat` line shape: "<insertions>\t<deletions>\t<path>", or
// "-\t-\t<path>" for a binary file (no line-based insert/delete count) —
// still counts toward filesChanged, just contributes 0 to insertions/
// deletions, same as GitHub's own PR diff summary treats a binary file.
function parseNumstat(output: string): GitDiffStats {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    const [added, removed] = line.split("\t");
    filesChanged++;
    if (added !== "-") insertions += Number(added) || 0;
    if (removed !== "-") deletions += Number(removed) || 0;
  }
  return { filesChanged, insertions, deletions };
}

const WORKFLOW_DIR = ".github/workflows/";

/** Changed paths under `.github/workflows/` from `--name-only -z --no-renames`
 * output. Not derived from `--numstat`: that prints a rename that shares a
 * leading directory in brace form (`.github/{foo => workflows}/ci.yml`), whose
 * text contains no `.github/workflows/` at all, so a `git mv` into the
 * directory would read as no workflow change. `--no-renames` reports a rename
 * as a delete plus an add with both full paths, and `-z` avoids C-quoting. */
function parseWorkflowFiles(output: string): string[] {
  return output.split("\0").filter((p) => p.startsWith(WORKFLOW_DIR));
}

const FETCH_ORIGIN_TIMEOUT_MS = 60_000;

/** Best-effort `git fetch origin` so the workflow gate compares against the
 * remote's current default branch, not whatever the clone last saw. Resolves
 * false on any failure (offline, no remote, timeout); callers keep gating on
 * the cached ref. A clone with no `origin` has nothing to be stale against and
 * reads as fetched. Never throws. */
export async function fetchOriginForGate(cwd: string): Promise<boolean> {
  if (!isGitRepo(cwd)) return true;
  const fetched = await runGitStdout({
    cwd,
    args: ["fetch", "origin", "--quiet"],
    timeoutMs: FETCH_ORIGIN_TIMEOUT_MS,
    capture: "stdout",
  });
  if (fetched !== null) return true;
  const originUrl = await runGitStdout({
    cwd,
    args: ["config", "--get", "remote.origin.url"],
    timeoutMs: GIT_TIMEOUT_MS,
    capture: "stdout",
  });
  return originUrl === null;
}

/** Whether `branch` already exists on `origin`, asked of the remote itself
 * (`git ls-remote`, so a stale `refs/remotes/origin/<branch>` never counts and
 * a single-branch clone's refspec does not matter, and no local ref is written
 * that a concurrent fetch could hold locked). Tri-state: `true`/`false` is an
 * answer, `null` means it could not be asked (not a repo, an unusable branch
 * name, or the git call failed) and the caller must propose nothing on it.
 * Never throws. */
export async function branchExistsOnOrigin(cwd: string, branch: string): Promise<boolean | null> {
  if (!isPlainBranchName(branch) || !isGitRepo(cwd)) return null;
  const out = await runGitStdout({
    cwd,
    args: ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
    timeoutMs: FETCH_ORIGIN_TIMEOUT_MS,
    capture: "stdout",
  });
  if (out === null) return null;
  return out.split("\n").some((line) => line.split("\t")[1]?.trim() === `refs/heads/${branch}`);
}

/** Paths under `.github/workflows/` that `baseRef` changed since its
 * merge-base with HEAD (`git diff HEAD...<baseRef>`), or `null` when the diff
 * could not be read. Non-empty means the branch is behind the default branch
 * AND the default branch changed workflows since: GitHub reads such a push of
 * a new branch as "this push changes workflows". Strict history, like the
 * branch's own listing, since the merge-base decides the answer. */
export async function getUpstreamWorkflowFiles(
  cwd: string,
  baseRef: string,
): Promise<string[] | null> {
  if (!isGitRepo(cwd)) return null;
  const output = await runGitStdout({
    cwd,
    args: ["diff", `HEAD...${baseRef}`, "--name-only", "-z", "--no-renames", "--", WORKFLOW_DIR],
    globalArgs: GIT_STRICT_HISTORY,
    timeoutMs: GIT_TIMEOUT_MS,
    capture: "stdout",
    extraEnv: GIT_STRICT_HISTORY_ENV,
  });
  return output === null ? null : parseWorkflowFiles(output);
}

/** Resolve the default base ref for a git working tree: the remote's HEAD
 * branch (`origin/main`, `origin/master`, etc), or `null` when no remote
 * tracking refs exist yet (unfetched repo, no origin remote). Never throws.
 *
 * Resolution order:
 *   1. `git symbolic-ref refs/remotes/origin/HEAD` — authoritative default
 *   2. `git rev-parse --verify origin/main` — common convention fallback
 *   3. `git rev-parse --verify origin/master` — legacy convention fallback
 *   4. `null` — no remote tracking data at all
 *
 * Called on every `base=AUTO` request, BEFORE getDiffStats' own cache is
 * consulted, and it costs 1-3 synchronous git spawns that block the event
 * loop (and, on a console-less Windows agent, used to flash a window each).
 * A fast-polling primary made that ~1 req/s, so the answer is cached per cwd
 * for BASE_REF_CACHE_TTL_MS: the remote HEAD essentially never changes. */
const BASE_REF_CACHE_TTL_MS = 30_000;
// A null (no origin refs yet: local-only repo, or not fetched) is cached only
// briefly, so it still flips within seconds of a fetch landing (the workflow
// gate reads null as "base unresolved") while a local-only project polled at
// ~1 req/s stops paying 3 blocking spawns per request.
const BASE_REF_NEGATIVE_TTL_MS = 3_000;
const BASE_REF_CACHE_MAX = 256;
const baseRefCache = new Map<string, { ts: number; ref: string | null }>();

function baseRefTtl(ref: string | null): number {
  return ref === null ? BASE_REF_NEGATIVE_TTL_MS : BASE_REF_CACHE_TTL_MS;
}

export function getDefaultBaseRef(cwd: string, opts: { fresh?: boolean } = {}): string | null {
  const hit = baseRefCache.get(cwd);
  if (hit) {
    // `fresh` (the push/workflow gates, `?fresh=1`) never reads a cached answer.
    if (!opts.fresh && Date.now() - hit.ts < baseRefTtl(hit.ref)) return hit.ref;
    baseRefCache.delete(cwd);
  }
  const ref = resolveDefaultBaseRef(cwd);
  // The key is the raw cwd, including per-task worktree paths that outlive
  // their worktrees, so bound the map: sweep expired entries, then evict the
  // oldest if still full.
  if (baseRefCache.size >= BASE_REF_CACHE_MAX) {
    const now = Date.now();
    for (const [key, entry] of baseRefCache) {
      if (now - entry.ts >= baseRefTtl(entry.ref)) baseRefCache.delete(key);
    }
    if (baseRefCache.size >= BASE_REF_CACHE_MAX) {
      const oldest = baseRefCache.keys().next().value;
      if (oldest !== undefined) baseRefCache.delete(oldest);
    }
  }
  baseRefCache.set(cwd, { ts: Date.now(), ref });
  return ref;
}

function resolveDefaultBaseRef(cwd: string): string | null {
  if (!isGitRepo(cwd)) return null;

  const tryRef = (ref: string): string | null => {
    const result = spawnSync("git", [...GIT_NO_AUTO_GC, "-C", cwd, "rev-parse", "--verify", ref], {
      stdio: ["ignore", "pipe", "ignore"],
      env: gitEnv(),
    });
    return result.status === 0 && result.stdout ? ref : null;
  };

  // Step 1: symbolic-ref gives us the authoritative default (e.g.,
  // "refs/remotes/origin/main" → "origin/main" after stripping prefix).
  const sym = spawnSync(
    "git",
    [...GIT_NO_AUTO_GC, "-C", cwd, "symbolic-ref", "refs/remotes/origin/HEAD"],
    {
      stdio: ["ignore", "pipe", "ignore"],
      env: gitEnv(),
    },
  );
  if (sym.status === 0 && sym.stdout) {
    const match = sym.stdout.toString("utf8").match(/^refs\/remotes\/(.+)$/m);
    if (match) return match[1];
  }

  // Steps 2-3: fallback checks for common branch names.
  return tryRef("origin/main") ?? tryRef("origin/master") ?? null;
}

/** In-memory `{ cwd → { ts, result } }` cache — same shape and TTL as
 * git-status.ts's own, kept as a separate map (not shared with that
 * module's cache) since the two are independent git invocations against
 * the same cwd and either can legitimately be requested without the other. */
const CACHE_TTL_MS = 5_000;
const cache = new Map<string, { ts: number; result: GitDiffStats | null }>();
const inFlight = new Map<string, Promise<GitDiffStats | null>>();
const fileDiffInFlight = new Map<string, Promise<string | null>>();

/**
 * Best-effort diff stats for `cwd`: files changed + insertions/deletions
 * against HEAD (or against `<baseRef>...HEAD` when `baseRef` is set), or
 * `null` when `cwd` isn't a git repo, has no commits yet, or `git` itself
 * fails. Never throws. Cached for `CACHE_TTL_MS` with a compound key
 * `(cwd, baseRef)` — the cache differentiates between base and no-base
 * lookups, preventing cross-contamination.
 */
export async function getDiffStats(
  cwd: string,
  baseRef?: string,
  // The workflow-change approval gate decides whether a push may go out, so
  // it must not read a result up to CACHE_TTL_MS old (or join an in-flight
  // run that started before the latest commit).
  opts: { fresh?: boolean } = {},
): Promise<GitDiffStats | null> {
  if (!isGitRepo(cwd)) return null;

  const cacheKey = baseRef ? `${cwd}\0${baseRef}` : cwd;

  if (!opts.fresh) {
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return cached.result;
    }
    const pending = inFlight.get(cacheKey);
    if (pending) return pending;
  }

  // Sequential, not parallel: stats are polled for every session, so a second
  // concurrent git process per poll is real load, and when numstat already
  // failed there is nothing to attach paths to.
  const strict = opts.fresh === true;
  const promise = runGitDiffNumstat(cwd, baseRef, undefined, strict)
    .then(async (output) => {
      if (output === null) return null;
      const result = parseNumstat(output);
      // Left absent, not [], when the name listing fails: absent means
      // "unknown" to the workflow-change gate, [] means "none".
      const names = await runGitDiffNumstat(
        cwd,
        baseRef,
        ["--name-only", "-z", "--no-renames"],
        strict,
      );
      if (names !== null) result.workflowFiles = parseWorkflowFiles(names);
      cache.set(cacheKey, { ts: Date.now(), result });
      return result;
    })
    .finally(() => {
      inFlight.delete(cacheKey);
    });
  inFlight.set(cacheKey, promise);
  return promise;
}

// B9 — getFileDiff below previously had no upper bound on patch size: a
// single huge generated diff (a vendored dependency bump, a lockfile
// regen) accumulates an unbounded string, and GIT_TIMEOUT_MS's 5s timeout
// doesn't help — a local `git diff` streams fast, well within that window,
// long before it produces megabytes of output. 2 MiB mirrors the order of
// magnitude this codebase already uses for other single in-memory buffers
// it deliberately bounds (SCROLLBACK_MAX_BYTES in scrollback-buffer.ts is 1 MiB
// per session; the various *_BACKPRESSURE_MAX_BUFFERED_BYTES constants in
// terminal.ts/browser.ts/ws-pipe.ts/task-events.ts are 4 MiB) — large
// enough that no single-file diff a human would actually read through hits
// it, small enough to bound memory against a pathological one.
const FILE_DIFF_MAX_BYTES = 2 * 1024 * 1024;
// parseUnifiedDiff (frontend/src/diffUtils.ts) classifies every line by its
// leading characters and falls through to a plain "context" line for
// anything it doesn't recognize, so appending human-readable text after the
// real patch content renders safely rather than corrupting the diff view.
const FILE_DIFF_TRUNCATED_MARKER =
  "\n\n[diff truncated: exceeds 2 MiB, showing the first part only]\n";

/** Best-effort unified diff for a single file against HEAD (or
 * `<baseRef>...HEAD` when `baseRef` is set). Returns the raw patch text or
 * `null` on any failure (not a repo, missing file, git error, timeout).
 * Truncated with a trailing marker (see FILE_DIFF_TRUNCATED_MARKER) once the
 * accumulated patch exceeds FILE_DIFF_MAX_BYTES, rather than buffering the
 * whole thing. Never throws. Cache-deliberately absent — this is a
 * user-click-triggered fetch (not a poll loop), and the patch is inherently
 * single-use.
 */
function runDiffProcess(args: string[]): Promise<{ out: string | null; code: number | null }> {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const child = spawnChild("git", [...GIT_NO_AUTO_GC, ...args], {
      stdio: ["ignore", "pipe", "ignore"],
      env: gitEnv(),
    });

    // B9 — the same escalation/listener-detach shape as git-run.ts's
    // contract (see there for the full rationale).
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };
    const killWithEscalation = () => {
      child.kill(); // SIGTERM
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, GIT_KILL_ESCALATION_MS);
    };

    const finish = (out: string | null, code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onStdoutData);
      resolve({ out, code });
    };

    let stdoutBytes = 0;
    const onStdoutData = (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > FILE_DIFF_MAX_BYTES) {
        // B9 — stop accumulating and end the process rather than let a huge
        // diff keep growing `stdout`; return only what's been buffered so
        // far plus the marker, not the full (unbounded) patch.
        killWithEscalation();
        finish(stdout + FILE_DIFF_TRUNCATED_MARKER, 0);
        return;
      }
      stdout += chunk.toString("utf8");
    };
    child.stdout?.on("data", onStdoutData);

    const timer = setTimeout(() => {
      killWithEscalation();
      finish(null, null);
    }, GIT_TIMEOUT_MS);

    child.on("error", () => {
      clearKillTimer();
      finish(null, null);
    });
    child.on("close", (code) => {
      clearKillTimer();
      // git diff exit codes: 0 = no differences found, 1 = differences
      // found, >1 = error. Either 0 or 1 is valid — stdout content is the
      // patch in both cases (empty when exit 0, populated when exit 1).
      finish(code != null && code <= 1 ? stdout || null : null, code);
    });
  });
}

export async function getFileDiff(
  cwd: string,
  filePath: string,
  baseRef?: string,
): Promise<string | null> {
  if (!isGitRepo(cwd)) return null;

  const key = baseRef ? `${cwd}\0${filePath}\0${baseRef}` : `${cwd}\0${filePath}`;
  const pending = fileDiffInFlight.get(key);
  if (pending) return pending;

  const promise = (async () => {
    const args = baseRef
      ? ["-C", cwd, "diff", `${baseRef}...HEAD`, "--", filePath]
      : ["-C", cwd, "diff", "HEAD", "--", filePath];
    const { out: patch, code } = await runDiffProcess(args);
    if (patch) return patch;

    // If working-tree diff against HEAD exited (code !== null, i.e. did not
    // time out or fail to spawn — covers both code === 0 in a normal repo and
    // code === 128 in a freshly initialized repo with an unborn HEAD) with no
    // output, check if filePath is an untracked file on disk or a staged file
    // in an unborn-HEAD repo.
    if (!baseRef && code !== null) {
      const resolvedCwd = path.resolve(cwd);
      const fullPath = path.resolve(cwd, filePath);
      if (fullPath.startsWith(resolvedCwd + path.sep)) {
        const { out: lsOut } = await runDiffProcess([
          "-C",
          cwd,
          "ls-files",
          "--others",
          "-z",
          "--",
          filePath,
        ]);
        if (lsOut === `${filePath}\0`) {
          const { out: untrackedPatch } = await runDiffProcess([
            "-C",
            cwd,
            "diff",
            "--no-index",
            "--",
            "/dev/null",
            filePath,
          ]);
          if (untrackedPatch) return untrackedPatch;
        } else if (code === 128) {
          const { out: stagedPatch } = await runDiffProcess([
            "-C",
            cwd,
            "diff",
            "--cached",
            "--",
            filePath,
          ]);
          if (stagedPatch) return stagedPatch;
        }
      }
    }
    return null;
  })().finally(() => {
    fileDiffInFlight.delete(key);
  });

  fileDiffInFlight.set(key, promise);
  return promise;
}

/** Exported for tests only: how many cwds the base-ref cache holds. */
export function baseRefCacheSizeForTests(): number {
  return baseRefCache.size;
}

/** Exported for tests only — production never needs to clear this. */
export function clearGitDiffStatsCacheForTests(): void {
  cache.clear();
  inFlight.clear();
  fileDiffInFlight.clear();
  baseRefCache.clear();
}

export interface BranchHeadComparison {
  /** True only when the PR head is a strict ancestor of the worktree's tip. */
  ahead: boolean;
  /** True when both commits resolve to the same tree object. */
  sameTree: boolean;
  /** The tip that was compared, for logging; null when it could not be read. */
  tip: string | null;
  /**
   * True only when the tip is known to carry commits the pull request does
   * not: it is ahead, or the two commits both exist and neither contains the
   * other (diverged). A tip that is behind the PR, or that cannot be compared
   * (the PR commit is not in this checkout — a human push or "Update branch"
   * this worktree has not fetched), is false. Holding those cannot make the
   * heads meet (#3639 review).
   */
  carriesCommits: boolean;
}

/** Compare the branch ref sent by the push, even when the worktree HEAD is detached. */
export async function compareBranchToCommit(
  cwd: string,
  branch: string,
  prHeadSha: string,
): Promise<BranchHeadComparison> {
  const tip = await resolveCommitSha(cwd, `refs/heads/${branch}`);
  const result = { ahead: false, tip, carriesCommits: false, sameTree: false };
  if (!tip) return result;
  const tipTree = await resolveTreeSha(cwd, tip);
  const prTree = tip === prHeadSha ? tipTree : await resolveTreeSha(cwd, prHeadSha);
  result.sameTree = tipTree !== null && tipTree === prTree;
  if (tip === prHeadSha) return result;

  const ahead = await isAncestorOf(cwd, prHeadSha, tip);
  if (ahead) return { ...result, ahead, carriesCommits: true };
  // An unfetched PR head cannot distinguish a behind tip from a diverged one.
  if (!(await resolveCommitSha(cwd, prHeadSha))) return result;
  return { ...result, carriesCommits: !(await isAncestorOf(cwd, tip, prHeadSha)) };
}

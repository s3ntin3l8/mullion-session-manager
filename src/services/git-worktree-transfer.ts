import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_WORKTREE_BUNDLE_BYTES } from "../shared/constants.js";
import { gitIdentityEnv, longPathArgs } from "./git-env.js";
import type { GitWorktreeInfo } from "./git-refs.js";
import { GIT_FETCH_TIMEOUT_MS, runGitResult, type GitResult } from "./git-run.js";
import {
  removeFailedAdd,
  runWorktreeAdd,
  WORKTREE_ADD_TIMEOUT_MESSAGE,
} from "./git-worktree-failed-add.js";
import { WORKTREE_ADD_ATTEMPT_MS } from "./git-worktree-timeouts.js";
import { isSafeAbsolutePath, resolveWithin } from "./safe-path.js";

// Worktree state transfer between hosts (issue #4009): exports a checkout or
// worktree's current HEAD plus uncommitted tracked changes and untracked,
// non-ignored files as a `git bundle`, and imports that bundle into a new
// Mullion-managed worktree on a new branch on the target host.
//
// Design invariants:
// - Export never modifies the source checkout's HEAD, branch, index, refs, or
//   working tree files. Even temporary tree/commit objects are written into a
//   temp GIT_OBJECT_DIRECTORY with the source's objects dir as an alternate,
//   so the source's `.git/` directory is byte-for-byte unchanged.
// - Import never modifies an existing checkout, branch, or HEAD. It fetches
//   from the bundle into private temporary refs under `refs/mullion-import/`,
//   creates a new branch + worktree under `<cwd>/.mullion-worktrees/`, and
//   restores the snapshot as uncommitted changes. Any failure rolls back the
//   worktree, branch, and temporary refs.
// - Nothing is ever pushed to any git remote.

const BUNDLE_HEAD_REF = "refs/mullion-transfer/head";
const BUNDLE_SNAPSHOT_REF = "refs/mullion-transfer/snapshot";
const ALLOWED_BUNDLE_REFS = new Set([BUNDLE_HEAD_REF, BUNDLE_SNAPSHOT_REF]);
const BUNDLE_HEADER_V2 = Buffer.from("# v2 git bundle\n", "ascii");
const BUNDLE_HEADER_V3 = Buffer.from("# v3 git bundle\n", "ascii");
const WORKTREES_DIR_NAME = ".mullion-worktrees";
const WORKTREES_EXCLUDE_PATTERN = `/${WORKTREES_DIR_NAME}/`;

const FULL_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_REF_COMPONENT_LENGTH = 200;
export const WORKTREE_GIT_COMMAND_TIMEOUT_MS = 60_000;
/** Sequential local git commands `exportWorktreeState` runs on the full dirty path. */
export const WORKTREE_EXPORT_GIT_COMMAND_COUNT = 15;
/** Sequential non-fetch git commands `importWorktreeState` runs around `git fetch origin` (including one `show-ref` probe, three rollback commands on snapshot-restore failure, and two temp-ref deletes; `pickUniqueWorktreeTarget` can probe up to 50 times when candidate branches exist without directories). */
export const WORKTREE_IMPORT_GIT_COMMAND_COUNT = 16;
/** Worst-case sequential agent-side budget for exporting a worktree bundle. */
export const WORKTREE_EXPORT_TIMEOUT_MS =
  WORKTREE_EXPORT_GIT_COMMAND_COUNT * WORKTREE_GIT_COMMAND_TIMEOUT_MS;
/** Worst-case sequential agent-side budget for importing a worktree bundle. One
 * of the counted commands is the `git worktree add`, which has its own limit. */
export const WORKTREE_IMPORT_TIMEOUT_MS =
  GIT_FETCH_TIMEOUT_MS +
  (WORKTREE_IMPORT_GIT_COMMAND_COUNT - 1) * WORKTREE_GIT_COMMAND_TIMEOUT_MS +
  WORKTREE_ADD_ATTEMPT_MS;

const SNAPSHOT_IDENTITY = { name: "Mullion Snapshot", email: "mullion@localhost" };

function runGit(
  cwd: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  timeoutMs = WORKTREE_GIT_COMMAND_TIMEOUT_MS,
): Promise<GitResult> {
  return runGitResult({ cwd, args, timeoutMs, extraEnv });
}

function sanitizeRefComponent(value: string): string {
  const cleaned = value
    .slice(0, MAX_REF_COMPONENT_LENGTH)
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned.length > 0 ? cleaned : "transfer";
}

function stderrTail(stderr: string, maxChars = 400): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const tail = lines.slice(-5).join("\n");
  return tail.length > maxChars ? tail.slice(tail.length - maxChars) : tail;
}

function hasGitBundleHeader(bundle: Buffer): boolean {
  return (
    bundle.subarray(0, BUNDLE_HEADER_V2.length).equals(BUNDLE_HEADER_V2) ||
    bundle.subarray(0, BUNDLE_HEADER_V3.length).equals(BUNDLE_HEADER_V3)
  );
}

function ensureWorktreesExcluded(projectRoot: string): void {
  let realRoot: string;
  let realExcludePath: string;
  try {
    realRoot = realpathSync(projectRoot);
    const excludePath = resolveWithin(realRoot, ".git/info/exclude");
    realExcludePath = realpathSync(excludePath);
  } catch {
    return;
  }
  // Exact match rejects symlinks at .git, .git/info, or exclude even if they
  // point elsewhere inside realRoot. Route callers also gate projectRoot via
  // requireWithinRoots (PROJECTS_ROOTS).
  const expectedExcludePath = path.join(realRoot, ".git", "info", "exclude");
  if (realExcludePath !== expectedExcludePath) return;

  if (realExcludePath.startsWith(realRoot + path.sep)) {
    let fd: number | undefined;
    try {
      fd = openSync(
        realExcludePath,
        fsConstants.O_RDWR | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW,
      );
      if (!fstatSync(fd).isFile()) return;
      const existing = readFileSync(fd, "utf8");
      if (existing.split("\n").some((line) => line.trim() === WORKTREES_EXCLUDE_PATTERN)) return;
      const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
      writeSync(fd, `${separator}${WORKTREES_EXCLUDE_PATTERN}\n`, null, "utf8");
    } catch {
      // Best-effort only.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

export function isValidFullSha(sha: string): boolean {
  return FULL_SHA_RE.test(sha);
}

/** Human-readable refusal when a worktree bundle exceeds the size limit. */
export function bundleTooLargeError(
  sizeBytes: number,
  limitBytes: number = MAX_WORKTREE_BUNDLE_BYTES,
): string {
  const formatMiB = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `Worktree bundle is ${formatMiB(sizeBytes)} (${sizeBytes} bytes), which exceeds the ${formatMiB(limitBytes)} (${limitBytes} bytes) limit; push the branch and try again.`;
}

export type ExportWorktreeStateReason =
  "invalid-cwd" | "not-a-repo" | "no-commits" | "too-large" | "export-failed";

export interface ExportWorktreeStateSuccess {
  ok: true;
  /** Raw `git bundle` bytes; empty Buffer when HEAD is already on a remote-tracking ref and the tree is clean. */
  bundle: Buffer;
  headSha: string;
  /** Current branch name on the source, or null when HEAD is detached. */
  branch: string | null;
  /** True when the bundle includes a snapshot commit of uncommitted changes. */
  hasSnapshot: boolean;
  sizeBytes: number;
}

export interface ExportWorktreeStateFailure {
  ok: false;
  reason: ExportWorktreeStateReason;
  error: string;
  sizeBytes?: number;
  limitBytes?: number;
}

export type ExportWorktreeStateResult = ExportWorktreeStateSuccess | ExportWorktreeStateFailure;

/**
 * Exports a worktree or checkout's state as a `git bundle` containing the
 * current branch tip (excluding commits already reachable from remote-tracking
 * refs) plus an optional snapshot commit of tracked changes and untracked,
 * non-ignored files.
 *
 * Uses a temporary index and temporary object directory so the source
 * checkout is byte-for-byte unchanged, including its `.git/index`.
 */
export async function exportWorktreeState(cwd: string): Promise<ExportWorktreeStateResult> {
  if (!isSafeAbsolutePath(cwd)) {
    return {
      ok: false,
      reason: "invalid-cwd",
      error: `cwd "${cwd}" must be an absolute path with no '..' segments`,
    };
  }
  const projectRoot = path.resolve(cwd);

  const inside = await runGit(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return { ok: false, reason: "not-a-repo", error: "Path is not a git repository" };
  }

  const headRes = await runGit(projectRoot, ["rev-parse", "--verify", "HEAD"]);
  if (headRes.code !== 0 || !isValidFullSha(headRes.stdout.trim())) {
    return {
      ok: false,
      reason: "no-commits",
      error: stderrTail(headRes.stderr) || "Repository has no commits to export",
    };
  }
  const headSha = headRes.stdout.trim();

  const branchRes = await runGit(projectRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;

  const commonDirRes = await runGit(projectRoot, ["rev-parse", "--git-common-dir"]);
  if (commonDirRes.code !== 0) {
    return {
      ok: false,
      reason: "export-failed",
      error: stderrTail(commonDirRes.stderr) || "Failed to locate git common dir",
    };
  }
  const srcCommonDir = path.resolve(projectRoot, commonDirRes.stdout.trim());
  const srcObjectsDir = path.join(srcCommonDir, "objects");

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mullion-wt-export-"));
  try {
    const tmpObjectsDir = path.join(tmpDir, "objects");
    mkdirSync(tmpObjectsDir);
    const tmpIndex = path.join(tmpDir, "index");
    const tmpEnv: NodeJS.ProcessEnv = {
      GIT_INDEX_FILE: tmpIndex,
      GIT_OBJECT_DIRECTORY: tmpObjectsDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: srcObjectsDir,
      ...gitIdentityEnv(SNAPSHOT_IDENTITY),
    };

    // Build snapshot tree from HEAD + working tree (tracked changes, deletions,
    // binary files, and untracked non-ignored files) without touching real index.
    const readTree = await runGit(projectRoot, ["read-tree", "HEAD"], tmpEnv);
    if (readTree.code !== 0) {
      return {
        ok: false,
        reason: "export-failed",
        error: stderrTail(readTree.stderr) || "Failed to initialize temporary index",
      };
    }

    const addAll = await runGit(projectRoot, ["add", "-A"], tmpEnv);
    if (addAll.code !== 0) {
      return {
        ok: false,
        reason: "export-failed",
        error: stderrTail(addAll.stderr) || "Failed to stage worktree state into temporary index",
      };
    }

    const writeTree = await runGit(projectRoot, ["write-tree"], tmpEnv);
    if (writeTree.code !== 0 || !isValidFullSha(writeTree.stdout.trim())) {
      return {
        ok: false,
        reason: "export-failed",
        error: stderrTail(writeTree.stderr) || "Failed to write snapshot tree",
      };
    }
    const snapshotTreeSha = writeTree.stdout.trim();

    const headTreeRes = await runGit(projectRoot, ["rev-parse", "HEAD^{tree}"], tmpEnv);
    if (headTreeRes.code !== 0 || !isValidFullSha(headTreeRes.stdout.trim())) {
      return {
        ok: false,
        reason: "export-failed",
        error: stderrTail(headTreeRes.stderr) || "Failed to read HEAD tree",
      };
    }
    const headTreeSha = headTreeRes.stdout.trim();

    let hasSnapshot = false;
    let snapshotSha: string | null = null;
    if (snapshotTreeSha !== headTreeSha) {
      const commitTree = await runGit(
        projectRoot,
        ["commit-tree", snapshotTreeSha, "-p", headSha, "-m", "mullion worktree snapshot"],
        tmpEnv,
      );
      if (commitTree.code !== 0 || !isValidFullSha(commitTree.stdout.trim())) {
        return {
          ok: false,
          reason: "export-failed",
          error: stderrTail(commitTree.stderr) || "Failed to create snapshot commit",
        };
      }
      snapshotSha = commitTree.stdout.trim();
      hasSnapshot = true;
    }

    // Collect remote-tracking commit SHAs so we exclude commits already on remotes.
    const remotesRes = await runGit(projectRoot, [
      "for-each-ref",
      "--format=%(objectname)",
      "refs/remotes",
    ]);
    const remoteShas =
      remotesRes.code === 0
        ? [
            ...new Set(
              remotesRes.stdout
                .split("\n")
                .map((s) => s.trim())
                .filter((s) => isValidFullSha(s)),
            ),
          ]
        : [];

    // Initialize a bare temp repo pointing at both object directories so we can
    // create refs and run `git bundle create` without writing a single ref or
    // object into the source repository.
    const tmpRepo = path.join(tmpDir, "repo.git");
    mkdirSync(tmpRepo);
    const initRes = await runGit(tmpRepo, ["init", "--bare"], tmpEnv);
    if (initRes.code !== 0) {
      return {
        ok: false,
        reason: "export-failed",
        error: stderrTail(initRes.stderr) || "Failed to initialize temporary bundle repository",
      };
    }

    const updateHeadRef = await runGit(tmpRepo, ["update-ref", BUNDLE_HEAD_REF, headSha], tmpEnv);
    if (updateHeadRef.code !== 0) {
      return {
        ok: false,
        reason: "export-failed",
        error: stderrTail(updateHeadRef.stderr) || "Failed to create temporary head ref",
      };
    }

    const bundleRefs = [BUNDLE_HEAD_REF];
    if (snapshotSha !== null) {
      const updateSnapRef = await runGit(
        tmpRepo,
        ["update-ref", BUNDLE_SNAPSHOT_REF, snapshotSha],
        tmpEnv,
      );
      if (updateSnapRef.code !== 0) {
        return {
          ok: false,
          reason: "export-failed",
          error: stderrTail(updateSnapRef.stderr) || "Failed to create temporary snapshot ref",
        };
      }
      bundleRefs.push(BUNDLE_SNAPSHOT_REF);
    }

    // Check if there are any commits to bundle after excluding remote-tracking refs.
    const countArgs = ["rev-list", "--count", ...bundleRefs];
    if (remoteShas.length > 0) countArgs.push("--not", ...remoteShas);
    const countRes = await runGit(tmpRepo, countArgs, tmpEnv);
    if (countRes.code === 0 && countRes.stdout.trim() === "0") {
      return {
        ok: true,
        bundle: Buffer.alloc(0),
        headSha,
        branch,
        hasSnapshot: false,
        sizeBytes: 0,
      };
    }

    const bundlePath = path.join(tmpDir, "state.bundle");
    const bundleArgs = ["bundle", "create", bundlePath, ...bundleRefs];
    if (remoteShas.length > 0) bundleArgs.push("--not", ...remoteShas);
    const bundleRes = await runGit(tmpRepo, bundleArgs, tmpEnv);
    if (bundleRes.code !== 0) {
      return {
        ok: false,
        reason: "export-failed",
        error: stderrTail(bundleRes.stderr) || "Failed to create git bundle",
      };
    }

    const bundleFd = openSync(bundlePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    let sizeBytes: number;
    let bundle: Buffer;
    try {
      sizeBytes = fstatSync(bundleFd).size;
      if (sizeBytes > MAX_WORKTREE_BUNDLE_BYTES) {
        return {
          ok: false,
          reason: "too-large",
          error: bundleTooLargeError(sizeBytes, MAX_WORKTREE_BUNDLE_BYTES),
          sizeBytes,
          limitBytes: MAX_WORKTREE_BUNDLE_BYTES,
        };
      }
      bundle = readFileSync(bundleFd);
    } finally {
      closeSync(bundleFd);
    }
    return { ok: true, bundle, headSha, branch, hasSnapshot, sizeBytes };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface ImportWorktreeStateOptions {
  /** Target project checkout path. */
  cwd: string;
  /** Raw `git bundle` bytes (may be empty when source HEAD is already on a remote ref with no uncommitted changes). */
  bundle: Buffer;
  /** Expected HEAD commit SHA from export. */
  headSha: string;
  /** Source branch name, used to derive a new branch/worktree name when `seed` / `branchName` are omitted. */
  branch?: string | null;
  /** Whether the bundle contains a snapshot commit of uncommitted changes. */
  hasSnapshot: boolean;
  /** Optional worktree directory seed override. */
  seed?: string;
  /** Optional target branch name override (sanitized and uniquified if it already exists). */
  branchName?: string;
}

export type ImportWorktreeStateReason =
  | "invalid-cwd"
  | "invalid-head-sha"
  | "not-a-repo"
  | "too-large"
  | "missing-prerequisites"
  | "invalid-bundle"
  | "import-failed";

export interface ImportWorktreeStateSuccess {
  ok: true;
  path: string;
  branch: string;
  headSha: string;
}

export interface ImportWorktreeStateFailure {
  ok: false;
  reason: ImportWorktreeStateReason;
  error: string;
  sizeBytes?: number;
  limitBytes?: number;
}

export type ImportWorktreeStateResult = ImportWorktreeStateSuccess | ImportWorktreeStateFailure;

function isMissingPrerequisitesError(stderr: string): boolean {
  return /does not have|missing.*prerequisite|requires these refs|prerequisite commits|need.*commit/i.test(
    stderr,
  );
}

async function refExists(cwd: string, fullRef: string): Promise<boolean> {
  const res = await runGit(cwd, ["show-ref", "--verify", "--quiet", fullRef]);
  return res.code === 0;
}

function defaultImportBranch(directory: string): string {
  return `mullion/${directory}`;
}

/** Find the checkout of an import with a private seed and no branch override. */
export function findImportedWorktree(
  worktrees: GitWorktreeInfo[],
  seed: string,
): GitWorktreeInfo | undefined {
  const baseSeed = sanitizeRefComponent(seed);
  const matches = worktrees.filter(({ path: worktreePath, branch, isMain }) => {
    // The paths come from Git on the target, which can run on a different OS.
    const [directory, parent] = worktreePath.split(/[/\\]/).slice(-2).reverse();
    if (isMain || parent !== WORKTREES_DIR_NAME || branch !== defaultImportBranch(directory))
      return false;
    // The picker can append a counter or a short UUID on collision.
    return directory === baseSeed || directory.startsWith(`${baseSeed}-`);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

async function pickUniqueWorktreeTarget(
  projectRoot: string,
  baseDir: string,
  seedInput: string,
  branchInput: string | undefined,
): Promise<{ branch: string; worktreePath: string }> {
  const baseSeed = sanitizeRefComponent(seedInput);
  const baseBranch =
    branchInput && branchInput.length > 0
      ? branchInput
          .split("/")
          .map((seg) => sanitizeRefComponent(seg))
          .filter((seg) => seg.length > 0)
          .join("/") || defaultImportBranch(baseSeed)
      : defaultImportBranch(baseSeed);

  for (let i = 1; i <= 50; i++) {
    const suffix = i === 1 ? "" : `-${i}`;
    const candidateBranch = `${baseBranch}${suffix}`;
    const candidatePath = resolveWithin(baseDir, `${baseSeed}${suffix}`);
    if (
      !existsSync(candidatePath) &&
      !(await refExists(projectRoot, `refs/heads/${candidateBranch}`))
    ) {
      return { branch: candidateBranch, worktreePath: candidatePath };
    }
  }
  const unique = randomUUID().slice(0, 8);
  return {
    branch: `${baseBranch}-${unique}`,
    worktreePath: resolveWithin(baseDir, `${baseSeed}-${unique}`),
  };
}

/**
 * Fetches from `origin` (when configured), verifies the bundle, and creates a
 * new Mullion-managed worktree on a new branch at `headSha`, restoring any
 * snapshot commit as uncommitted changes.
 *
 * Never modifies an existing checkout, branch, or HEAD. Any failure cleans up
 * the worktree, branch, and temporary refs it created.
 */
export async function importWorktreeState(
  opts: ImportWorktreeStateOptions,
): Promise<ImportWorktreeStateResult> {
  const { cwd, bundle, headSha, hasSnapshot } = opts;

  if (!isSafeAbsolutePath(cwd)) {
    return {
      ok: false,
      reason: "invalid-cwd",
      error: `cwd "${cwd}" must be an absolute path with no '..' segments`,
    };
  }
  if (!isValidFullSha(headSha)) {
    return {
      ok: false,
      reason: "invalid-head-sha",
      error: "headSha must be a full lowercase hexadecimal commit SHA",
    };
  }
  if (bundle.length > MAX_WORKTREE_BUNDLE_BYTES) {
    return {
      ok: false,
      reason: "too-large",
      error: bundleTooLargeError(bundle.length, MAX_WORKTREE_BUNDLE_BYTES),
      sizeBytes: bundle.length,
      limitBytes: MAX_WORKTREE_BUNDLE_BYTES,
    };
  }

  const projectRoot = path.resolve(cwd);
  const inside = await runGit(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return { ok: false, reason: "not-a-repo", error: "Target path is not a git repository" };
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mullion-wt-import-"));
  const importId = randomUUID();
  const tempHeadRef = `refs/mullion-import/${importId}-head`;
  const tempSnapRef = `refs/mullion-import/${importId}-snapshot`;
  const tempRefsToClean: string[] = [];
  let createdWorktreePath: string | null = null;
  let attemptedWorktreePath: string | null = null;
  let createdBranch: string | null = null;
  let succeeded = false;

  try {
    // Best-effort fetch from origin if an origin remote is configured.
    let fetchError: string | null = null;
    const remoteRes = await runGit(projectRoot, ["remote", "get-url", "origin"]);
    if (remoteRes.code === 0 && remoteRes.stdout.trim().length > 0) {
      const fetchRes = await runGit(
        projectRoot,
        ["fetch", "--quiet", "origin"],
        {},
        GIT_FETCH_TIMEOUT_MS,
      );
      if (fetchRes.code !== 0) {
        fetchError = stderrTail(fetchRes.stderr) || "git fetch origin failed";
      }
    }

    let snapshotRefToRestore: string | null = null;
    if (bundle.length > 0) {
      if (!hasGitBundleHeader(bundle)) {
        return {
          ok: false,
          reason: "invalid-bundle",
          error: "Bundle does not have a valid git bundle header",
        };
      }
      // git bundle verify/list-heads and git fetch require a file path rather
      // than stdin. The buffer is bounded by MAX_WORKTREE_BUNDLE_BYTES, checked
      // for a v2/v3 bundle header, written exclusively (O_EXCL | O_NOFOLLOW,
      // 0o600) inside a private mkdtempSync directory (0o700), and always
      // removed in the outer finally block.
      const bundlePath = path.join(tmpDir, "state.bundle");
      const bundleFd = openSync(
        bundlePath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(bundleFd, bundle);
      } finally {
        closeSync(bundleFd);
      }

      const verifyRes = await runGit(projectRoot, ["bundle", "verify", bundlePath]);
      if (verifyRes.code !== 0) {
        const detail = stderrTail(verifyRes.stderr);
        if (isMissingPrerequisitesError(verifyRes.stderr)) {
          const fetchNote = fetchError ? ` (git fetch origin also failed: ${fetchError})` : "";
          return {
            ok: false,
            reason: "missing-prerequisites",
            error: `Target repository is missing prerequisite commits required by the bundle${fetchNote}: ${detail}`,
          };
        }
        return {
          ok: false,
          reason: "invalid-bundle",
          error: detail || "Bundle verification failed",
        };
      }

      const listRes = await runGit(projectRoot, ["bundle", "list-heads", bundlePath]);
      if (listRes.code !== 0) {
        return {
          ok: false,
          reason: "invalid-bundle",
          error: stderrTail(listRes.stderr) || "Failed to list refs in bundle",
        };
      }

      const presentRefs = new Set<string>();
      for (const line of listRes.stdout.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && ALLOWED_BUNDLE_REFS.has(parts[1]!)) {
          presentRefs.add(parts[1]!);
        }
      }

      const refspecs: string[] = [];
      if (presentRefs.has(BUNDLE_HEAD_REF)) {
        tempRefsToClean.push(tempHeadRef);
        refspecs.push(`+${BUNDLE_HEAD_REF}:${tempHeadRef}`);
      }
      if (presentRefs.has(BUNDLE_SNAPSHOT_REF)) {
        tempRefsToClean.push(tempSnapRef);
        refspecs.push(`+${BUNDLE_SNAPSHOT_REF}:${tempSnapRef}`);
      }
      if (refspecs.length === 0) {
        return {
          ok: false,
          reason: "invalid-bundle",
          error: "Bundle contains no expected worktree transfer refs",
        };
      }

      const fetchBundleRes = await runGit(projectRoot, [
        "fetch",
        "--quiet",
        bundlePath,
        ...refspecs,
      ]);
      if (fetchBundleRes.code !== 0) {
        const detail = stderrTail(fetchBundleRes.stderr);
        return {
          ok: false,
          reason: isMissingPrerequisitesError(fetchBundleRes.stderr)
            ? "missing-prerequisites"
            : "import-failed",
          error: detail || "Failed to fetch objects from bundle",
        };
      }

      if (hasSnapshot) {
        if (!presentRefs.has(BUNDLE_SNAPSHOT_REF)) {
          return {
            ok: false,
            reason: "invalid-bundle",
            error: "Expected snapshot ref is missing from the bundle",
          };
        }
        const snapParentRes = await runGit(projectRoot, [
          "rev-parse",
          "--verify",
          `${tempSnapRef}^`,
        ]);
        if (snapParentRes.code !== 0 || snapParentRes.stdout.trim() !== headSha) {
          return {
            ok: false,
            reason: "invalid-bundle",
            error: "Snapshot commit parent does not match the expected head SHA",
          };
        }
        snapshotRefToRestore = tempSnapRef;
      }
    } else if (hasSnapshot) {
      return {
        ok: false,
        reason: "invalid-bundle",
        error: "Snapshot requested but bundle is empty",
      };
    }

    // Confirm HEAD commit is now present in the target repository.
    const headTypeRes = await runGit(projectRoot, ["cat-file", "-t", headSha]);
    if (headTypeRes.code !== 0 || headTypeRes.stdout.trim() !== "commit") {
      const fetchNote = fetchError ? ` (git fetch origin also failed: ${fetchError})` : "";
      return {
        ok: false,
        reason: "missing-prerequisites",
        error: `Target repository does not contain commit ${headSha}${fetchNote}`,
      };
    }

    const baseDir = resolveWithin(projectRoot, WORKTREES_DIR_NAME);
    ensureWorktreesExcluded(projectRoot);

    const seedSource = opts.seed || opts.branch || `transfer-${headSha.slice(0, 8)}`;
    const { branch: newBranch, worktreePath } = await pickUniqueWorktreeTarget(
      projectRoot,
      baseDir,
      seedSource,
      opts.branchName,
    );

    // pickUniqueWorktreeTarget guarantees neither newBranch nor worktreePath
    // exists yet. Record both before `git worktree add` because git creates
    // the branch before failing on directory creation errors.
    createdBranch = newBranch;
    attemptedWorktreePath = worktreePath;

    const addRes = await runWorktreeAdd(projectRoot, [
      ...longPathArgs(),
      "worktree",
      "add",
      "--no-track",
      "-b",
      newBranch,
      worktreePath,
      headSha,
    ]);
    if (addRes.timedOut) {
      // The killed add leaves a locked registration, which would also keep the
      // branch from being deleted below.
      await removeFailedAdd(projectRoot, { baseDir, worktreePath, branch: null, baseSha: null });
      return { ok: false, reason: "import-failed", error: WORKTREE_ADD_TIMEOUT_MESSAGE };
    }
    if (addRes.code !== 0) {
      return {
        ok: false,
        reason: "import-failed",
        error: stderrTail(addRes.stderr) || "Failed to create worktree",
      };
    }
    createdWorktreePath = worktreePath;

    if (snapshotRefToRestore !== null) {
      // Materialize the snapshot tree (including deletions and binary files)
      // without moving HEAD, then unstage so all changes appear uncommitted.
      const readRes = await runGit(worktreePath, [
        "read-tree",
        "--reset",
        "-u",
        snapshotRefToRestore,
      ]);
      if (readRes.code !== 0) {
        return {
          ok: false,
          reason: "import-failed",
          error: stderrTail(readRes.stderr) || "Failed to restore snapshot files into worktree",
        };
      }
      const resetRes = await runGit(worktreePath, ["reset", "--mixed", "HEAD"]);
      if (resetRes.code !== 0) {
        return {
          ok: false,
          reason: "import-failed",
          error: stderrTail(resetRes.stderr) || "Failed to unstage restored snapshot changes",
        };
      }
    }

    succeeded = true;
    return { ok: true, path: worktreePath, branch: newBranch, headSha };
  } finally {
    if (!succeeded) {
      if (createdWorktreePath !== null) {
        await runGit(projectRoot, ["worktree", "remove", "--force", createdWorktreePath]);
        await runGit(projectRoot, ["worktree", "prune"]);
      } else if (attemptedWorktreePath !== null) {
        try {
          const realRoot = realpathSync(projectRoot);
          const expectedBase = path.join(realRoot, WORKTREES_DIR_NAME);
          const realBase = realpathSync(expectedBase);
          const resolvedAttempt = path.resolve(attemptedWorktreePath);
          const leafName = path.basename(resolvedAttempt);
          const safeCandidate = path.join(realBase, leafName);
          // Only remove a direct child of the real, non-symlinked .mullion-worktrees
          // directory under projectRoot. Route callers also gate projectRoot via
          // requireWithinRoots (PROJECTS_ROOTS).
          if (
            realBase === expectedBase &&
            leafName.length > 0 &&
            leafName !== "." &&
            leafName !== ".." &&
            resolvedAttempt ===
              path.resolve(path.join(projectRoot, WORKTREES_DIR_NAME), leafName) &&
            safeCandidate.startsWith(realBase + path.sep)
          ) {
            rmSync(safeCandidate, { recursive: true, force: true });
          }
        } catch {
          // Best-effort cleanup (e.g. ENOENT/ENOTDIR when .mullion-worktrees is missing or a file).
        }
        await runGit(projectRoot, ["worktree", "prune"]);
      }
      if (createdBranch !== null) {
        await runGit(projectRoot, ["branch", "-D", createdBranch]);
      }
    }
    for (const ref of tempRefsToClean) {
      await runGit(projectRoot, ["update-ref", "-d", ref]);
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

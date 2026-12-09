import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  elsewhereReason,
  repoContext,
  type DevWorktreeOptions,
  type RepoContext,
} from "./dev-worktrees.js";
import { listWorktrees, resolveCommitSha } from "./git-refs.js";
import { runGit } from "./git-run.js";
import { containsMount } from "./mount-boundaries.js";
import { dirSize } from "./temp-storage.js";
import {
  DEFAULT_WORKTREE_ARTIFACT_IDLE_DAYS,
  WORKTREE_ARTIFACT_IDS,
  WORKTREE_ARTIFACT_OPT_INS,
  type WorktreeArtifactId,
} from "../shared/constants.js";
import type {
  WorktreeArtifactDir,
  WorktreeArtifactEntry,
  WorktreeArtifactReason,
  WorktreeArtifactStatus,
} from "../shared/types.js";
export type {
  WorktreeArtifactDir,
  WorktreeArtifactEntry,
  WorktreeArtifactStatus,
} from "../shared/types.js";

// Rebuildable build output inside worktrees that are legitimately kept (#3949):
// a worktree with a live session, an active task, or a merged branch still open
// in a session is rightly never removed whole, yet most of its bytes can be a
// `target/` or `node_modules/`. Only the directories below are ever touched, by
// the ids a client names; the paths are built here, relative to a worktree git
// itself listed under a known project's `.mullion-worktrees/` or `.wt/`.
// Everything is rebuilt by the next build or install, so cleaning is opt-in per
// type and only runs in the aggressive tier.
const ARTIFACTS = [
  { id: "target", dir: "target" },
  { id: "src-tauri-target", dir: path.join("src-tauri", "target") },
  { id: "node-modules", dir: "node_modules" },
  { id: "next", dir: ".next" },
  { id: "turbo", dir: ".turbo" },
  { id: "dist", dir: "dist" },
  { id: "build", dir: "build" },
] as const satisfies ReadonlyArray<{ id: WorktreeArtifactId; dir: string }>;

const _everyArtifactIdHasAnEntry: Exclude<
  WorktreeArtifactId,
  (typeof ARTIFACTS)[number]["id"]
> extends never
  ? true
  : never = true;

const ROOT_DIRS = [".mullion-worktrees", ".wt"] as const;

// Same window `cache-storage.ts` uses for an entry some process may be writing.
const IN_USE_GRACE_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const GIT_TIMEOUT_MS = 30_000;

/** Keeps only known ids, once each, in allowlist order. */
export function sanitizeWorktreeArtifactIds(value: unknown): WorktreeArtifactId[] {
  const wanted = new Set(Array.isArray(value) ? value : []);
  return WORKTREE_ARTIFACT_IDS.filter((id) => wanted.has(id));
}

/** The artifact types the given (already two-sided-checked) opt-in ids switch on. */
export function artifactIdsFromOptIns(optIns: readonly string[]): WorktreeArtifactId[] {
  return WORKTREE_ARTIFACT_IDS.filter((id) => optIns.includes(WORKTREE_ARTIFACT_OPT_INS[id]));
}

export interface WorktreeArtifactProject {
  id: number;
  name: string;
  cwd: string;
}

export interface WorktreeArtifactOptions {
  /** Local projects only: remote hosts' worktrees live on another machine. */
  projects: WorktreeArtifactProject[];
  /** A live session or an open task is using this worktree. */
  inUse?: (project: WorktreeArtifactProject, worktreePath: string) => boolean;
  /** As `DevWorktreeOptions.mergedPr`. */
  mergedPr?: DevWorktreeOptions["mergedPr"];
  /** Days a worktree must have been still when its branch is not merged. */
  idleDays?: number;
  now?: number;
  /** Test seam: the /proc scanned for processes inside a worktree. */
  procDir?: string;
}

export interface WorktreeArtifactPruneResult {
  output: string;
  reclaimedBytes: number;
  error?: string;
}

interface Located {
  project: WorktreeArtifactProject;
  worktree: { path: string; branch: string | null };
  slug: string;
}

async function realOrResolved(p: string): Promise<string> {
  return fs.realpath(p).catch(() => path.resolve(p));
}

/** Registered linked worktrees directly inside a project's two roots. */
async function locate(project: WorktreeArtifactProject): Promise<Located[]> {
  const listed = await listWorktrees(project.cwd);
  if (!listed) return [];
  const root = await realOrResolved(project.cwd);
  const found: Located[] = [];
  for (const worktree of listed) {
    if (worktree.isMain) continue;
    const real = await realOrResolved(worktree.path);
    for (const dir of ROOT_DIRS) {
      const prefix = path.join(root, dir) + path.sep;
      if (real.startsWith(prefix)) {
        found.push({
          project,
          worktree: { path: real, branch: worktree.branch },
          slug: real.slice(prefix.length),
        });
        break;
      }
    }
  }
  return found;
}

/**
 * Whether any process has its working directory, an open file, its executable
 * or its command line inside `root`. Anything that can't be read counts as
 * "in use": a scan that fails never makes a worktree look idle.
 */
async function processUsing(root: string, procDir = "/proc"): Promise<boolean> {
  let pids: string[];
  try {
    pids = (await fs.readdir(procDir)).filter((n) => /^\d+$/.test(n));
  } catch {
    return true;
  }
  const inside = (p: string) => p === root || p.startsWith(root + path.sep);
  for (const pid of pids) {
    const base = path.join(procDir, pid);
    for (const link of ["cwd", "exe"]) {
      const target = await fs.readlink(path.join(base, link)).catch(() => "");
      if (target && inside(target)) return true;
    }
    const cmdline = await fs.readFile(path.join(base, "cmdline"), "utf8").catch(() => "");
    if (cmdline.replaceAll("\0", " ").includes(root)) return true;
    let fds: string[] = [];
    try {
      fds = await fs.readdir(path.join(base, "fd"));
    } catch (error) {
      // A process of another user can't be looked into; one that exited can.
      if ((error as NodeJS.ErrnoException).code === "EACCES") continue;
    }
    for (const fd of fds) {
      const target = await fs.readlink(path.join(base, "fd", fd)).catch(() => "");
      if (target && inside(target)) return true;
    }
  }
  return false;
}

/**
 * The newest mtime of a file under `root` (symlinks not followed), stopping at
 * the first one at or after `cutoff`: past that point the caller's answer is
 * fixed. Directories' own mtimes don't count: removing a build directory
 * touches its parent, and that must not make the worktree look busy.
 */
async function newestMtime(root: string, cutoff: number): Promise<number> {
  let newest = 0;
  const walk = async (dir: string): Promise<boolean> => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        const st = await fs.lstat(full);
        if (st.isDirectory()) {
          if (await walk(full)) return true;
          continue;
        }
        newest = Math.max(newest, st.mtimeMs);
        if (newest >= cutoff) return true;
      } catch {
        // vanished mid-walk
      }
    }
    return false;
  };
  await walk(root);
  return newest;
}

/** When HEAD last moved, from the worktree's reflog (as `dev-worktrees.ts`). */
async function lastCommitMs(worktreePath: string): Promise<number | null> {
  try {
    const dotGit = await fs.readFile(path.join(worktreePath, ".git"), "utf8");
    const gitdir = /^gitdir:\s*(.+)$/m.exec(dotGit)?.[1]?.trim();
    if (!gitdir) return null;
    const dir = path.resolve(worktreePath, gitdir);
    let newest = 0;
    for (const file of [path.join("logs", "HEAD"), "HEAD"]) {
      newest = Math.max(
        newest,
        (await fs.stat(path.join(dir, file)).catch(() => null))?.mtimeMs ?? 0,
      );
    }
    return newest > 0 ? newest : null;
  } catch {
    return null;
  }
}

/**
 * The one directory this type names inside the worktree, or null unless it is
 * safe to remove: a real directory (not a symlink, no symlinked parent), git
 * ignores it, it holds no tracked file, and no mount lies in it.
 */
async function eligibleDir(worktreePath: string, rel: string): Promise<string | null> {
  const full = path.join(worktreePath, rel);
  try {
    if (!(await fs.lstat(full)).isDirectory()) return null;
    if ((await fs.realpath(full)) !== full) return null;
  } catch {
    return null;
  }
  const ignored = await runGit({
    cwd: worktreePath,
    args: ["check-ignore", "-q", "--", rel],
    timeoutMs: GIT_TIMEOUT_MS,
    capture: "none",
  });
  if (ignored.code !== 0 || ignored.timedOut || ignored.spawnError) return null;
  // An ignore pattern can match a directory holding force-added files.
  const tracked = await runGit({
    cwd: worktreePath,
    args: ["ls-files", "-z", "--", rel],
    timeoutMs: GIT_TIMEOUT_MS,
    capture: "stdout",
  });
  if (tracked.code !== 0 || tracked.timedOut || tracked.spawnError || tracked.stdout !== "") {
    return null;
  }
  try {
    if (await containsMount(full)) return null;
  } catch {
    return null;
  }
  return full;
}

interface Verdict {
  reason: WorktreeArtifactReason;
  /** Directories git ignores and cleanup may remove, per type. */
  dirs: Array<{ id: WorktreeArtifactId; full: string }>;
}

/**
 * Whether this worktree's build output may go now, and which directories.
 * Run again right before each removal: nothing found here is trusted later.
 */
async function evaluate(
  located: Located,
  options: WorktreeArtifactOptions,
  types: readonly WorktreeArtifactId[],
  contexts: Map<number, Promise<RepoContext | null>>,
): Promise<Verdict | null> {
  const { project, worktree } = located;
  if (options.inUse?.(project, worktree.path)) return null;
  const now = options.now ?? Date.now();
  const idleDays = options.idleDays ?? DEFAULT_WORKTREE_ARTIFACT_IDLE_DAYS;

  // Cheap, git-only facts first: is the branch finished, or has it sat idle?
  const headSha = await resolveCommitSha(worktree.path, "HEAD");
  if (!headSha) return null;
  let pending = contexts.get(project.id);
  if (!pending) {
    pending = repoContext(project);
    contexts.set(project.id, pending);
  }
  const ctx = await pending;
  if (!ctx) return null;
  const merged = await elsewhereReason(ctx, worktree, headSha, options.mergedPr);
  let reason: WorktreeArtifactReason = "merged";
  if (!merged) {
    reason = "idle";
    const commit = await lastCommitMs(worktree.path);
    // Unknown is not idle.
    if (commit === null || now - commit < idleDays * DAY_MS) return null;
  }

  // No file touched recently: the grace window always, the idle window too when
  // the branch isn't merged. One walk answers both.
  const cutoff = now - (reason === "idle" ? idleDays * DAY_MS : IN_USE_GRACE_MS);
  if ((await newestMtime(worktree.path, cutoff)) >= cutoff) return null;
  if (await processUsing(worktree.path, options.procDir)) return null;

  const dirs: Verdict["dirs"] = [];
  for (const artifact of ARTIFACTS) {
    if (!types.includes(artifact.id)) continue;
    const full = await eligibleDir(worktree.path, artifact.dir);
    if (full) dirs.push({ id: artifact.id, full });
  }
  return dirs.length > 0 ? { reason, dirs } : null;
}

async function everyWorktree(options: WorktreeArtifactOptions): Promise<Located[]> {
  const seen = new Set<string>();
  const all: Located[] = [];
  for (const project of options.projects) {
    for (const located of await locate(project)) {
      // A worktree registered as a project of its own is listed by both.
      if (seen.has(located.worktree.path)) continue;
      seen.add(located.worktree.path);
      all.push(located);
    }
  }
  return all;
}

/** What each kept worktree's build output would free, for every directory type. */
export async function inspectWorktreeArtifacts(
  options: WorktreeArtifactOptions,
): Promise<WorktreeArtifactStatus> {
  const idleDays = options.idleDays ?? DEFAULT_WORKTREE_ARTIFACT_IDLE_DAYS;
  const contexts = new Map<number, Promise<RepoContext | null>>();
  const worktrees: WorktreeArtifactEntry[] = [];
  const totals = new Map<WorktreeArtifactId, number>();
  for (const located of await everyWorktree(options)) {
    const verdict = await evaluate(located, options, WORKTREE_ARTIFACT_IDS, contexts);
    if (!verdict) continue;
    const dirs: WorktreeArtifactDir[] = [];
    for (const { id, full } of verdict.dirs) {
      const bytes = await dirSize(full);
      dirs.push({ id, bytes });
      totals.set(id, (totals.get(id) ?? 0) + bytes);
    }
    worktrees.push({
      projectId: located.project.id,
      projectName: located.project.name,
      path: located.worktree.path,
      slug: located.slug,
      branch: located.worktree.branch,
      reason: verdict.reason,
      dirs,
      bytes: dirs.reduce((sum, d) => sum + d.bytes, 0),
    });
  }
  const byType = WORKTREE_ARTIFACT_IDS.flatMap((id) =>
    totals.has(id) ? [{ id, bytes: totals.get(id)! }] : [],
  );
  return {
    worktrees,
    byType,
    totalBytes: byType.reduce((sum, d) => sum + d.bytes, 0),
    idleDays,
  };
}

let pruneRunning = false;

/**
 * Removes the selected directory types from every kept worktree that passes
 * every check, re-run immediately before each removal. Types not named, and
 * ids not on the allowlist, are never touched. One failure doesn't stop the rest.
 */
export async function pruneWorktreeArtifacts(
  ids: readonly string[],
  options: WorktreeArtifactOptions,
): Promise<WorktreeArtifactPruneResult> {
  if (pruneRunning) throw new Error("WORKTREE_ARTIFACT_PRUNE_IN_PROGRESS");
  pruneRunning = true;
  try {
    const types = sanitizeWorktreeArtifactIds(ids);
    let reclaimedBytes = 0;
    let removed = 0;
    const errors: string[] = [];
    if (types.length > 0) {
      const contexts = new Map<number, Promise<RepoContext | null>>();
      for (const located of await everyWorktree(options)) {
        const verdict = await evaluate(located, options, types, contexts);
        if (!verdict) continue;
        for (const { id, full } of verdict.dirs) {
          try {
            // The slow walk first: whatever starts while it runs must still win.
            const before = await dirSize(full);
            // Then, adjacent to the unlink, everything that can change under it:
            // a session or task claim, a process or a fresh write, and the
            // symlink / ignored / untracked proof for this very directory.
            const rel = path.relative(located.worktree.path, full);
            if (options.inUse?.(located.project, located.worktree.path)) break;
            if (await processUsing(located.worktree.path, options.procDir)) break;
            const graceCutoff = (options.now ?? Date.now()) - IN_USE_GRACE_MS;
            if ((await newestMtime(located.worktree.path, graceCutoff)) >= graceCutoff) break;
            if ((await eligibleDir(located.worktree.path, rel)) !== full) continue;
            await fs.rm(full, { recursive: true, force: true });
            reclaimedBytes += before;
            removed += 1;
          } catch (error) {
            if (errors.length < 3) {
              errors.push(
                `${located.slug}/${id}: ${error instanceof Error ? error.message : "remove failed"}`,
              );
            }
          }
        }
      }
    }
    return {
      output: `Removed ${String(removed)} build output director${removed === 1 ? "y" : "ies"} from kept worktrees.`,
      reclaimedBytes,
      ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
    };
  } finally {
    pruneRunning = false;
  }
}

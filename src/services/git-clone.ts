// Mullion-owned checkout: clone a repo into the host's FIRST effective
// PROJECTS_ROOTS entry as `<root>/<name>`. There is deliberately no separate
// checkout root — the roots validator refuses anything overlapping Mullion's
// own data, and a root outside PROJECTS_ROOTS would be unreachable by the
// git/file routes and origin detection. Whether a checkout is Mullion-managed
// is recorded in `hostCwdsMeta.managed`, not in the path.
//
// Auth mirrors git-push.ts: the read token rides `-c http.extraHeader=...` on
// argv for this one invocation, never in the remote URL, so it is never
// written to `.git/config`; git-run.ts's redact() strips it from all output.
// Managed clones are https-only (an ssh remote only works where the user's
// keys are registered with the forge).
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { effectiveProjectsRoots } from "./agent-projects-roots.js";
import {
  cloneTempPid,
  isCloneBusy,
  markCloneBusy,
  newCloneTempName,
  releaseClone,
} from "./git-clone-busy.js";
import { normalizeGitRemote, readOriginUrl } from "./git-remote.js";
import { GIT_CLONE_TIMEOUT_MS, runGitCommand } from "./git-run.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { realpathExistingPrefix } from "./safe-path.js";

const GIT_QUERY_TIMEOUT_MS = 10_000;
/** `<name>`, `<name>-2`, … — a bound so a pathological directory can't spin forever. */
const MAX_NAME_ATTEMPTS = 50;

export type CloneFailureReason = "auth" | "no-roots" | "unreachable" | "failed";

export type CloneResult =
  | { ok: true; cwd: string; defaultBranch: string | null; reused: boolean }
  | { ok: false; reason: CloneFailureReason; detail: string };

const AUTH_FAILURE =
  /authentication failed|could not read (?:username|password)|terminal prompts disabled|invalid username or password|requested URL returned error: 40[13]|repository not found|permission denied/i;
const UNREACHABLE_FAILURE =
  /could not resolve host|failed to connect|connection (?:refused|timed out|reset)|timed out|network is unreachable|unable to access|early eof/i;

function classifyFailure(detail: string): CloneFailureReason {
  if (AUTH_FAILURE.test(detail)) return "auth";
  if (UNREACHABLE_FAILURE.test(detail)) return "unreachable";
  return "failed";
}

/** One local git query's trimmed stdout, or "" when it fails. */
async function queryGit(cwd: string, args: string[]): Promise<string> {
  const r = await runGitCommand(cwd, args, null, "", "", GIT_QUERY_TIMEOUT_MS);
  return r.ok ? r.stdout.trim() : "";
}

async function currentBranch(cwd: string): Promise<string | null> {
  return (await queryGit(cwd, ["symbolic-ref", "--short", "HEAD"])) || null;
}

/**
 * Whether the repository at `target` is a finished clone. `git clone` writes the
 * origin before it transfers anything, so a killed one matches on origin alone.
 * An empty upstream leaves no commit either, but a finished clone of one has its
 * unborn branch set to track origin, which git writes last.
 */
async function isFinishedClone(target: string): Promise<boolean> {
  // --git-dir: a `.git` too broken to be one must not resolve to a parent repo.
  const gitDir = `--git-dir=${path.join(target, ".git")}`;
  if (await queryGit(target, [gitDir, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"])) {
    return true;
  }
  const branch = await queryGit(target, [gitDir, "symbolic-ref", "--short", "HEAD"]);
  if (!branch) return false;
  return (await queryGit(target, [gitDir, "config", "--get", `branch.${branch}.remote`])) !== "";
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Best effort: what survives is swept by a later clone. */
async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

/** Removes the temporary clone directories a crash left under `root`. */
async function removeStaleCloneDirs(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const pid = cloneTempPid(entry.name);
    if (pid === null || !entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    // Ours is running while marked busy; another process's while it is alive.
    if (pid === process.pid ? isCloneBusy(LOCAL_HOST_ID, dir) : isProcessAlive(pid)) continue;
    await removeTempDir(dir);
  }
}

/** Whether `target`, symlinks followed, lies inside the real projects root. Throws if unresolvable. */
function isInside(realRoot: string, target: string): boolean {
  return realpathExistingPrefix(target).startsWith(realRoot + path.sep);
}

type Occupant = "free" | "reuse" | "taken";

/** What is at `target`: nothing (or an empty dir) to clone into, the same repo, or something else. */
function inspectTarget(root: string, dirName: string, wantedOrigin: string | null): Occupant {
  // Re-anchor under the root right where the filesystem is touched: the
  // directory name derives from request input, so refuse anything that
  // resolves outside `root` (also what lets static analysis see the guard).
  const target = path.resolve(root, dirName);
  if (!target.startsWith(root + path.sep)) return "taken";
  let stat;
  try {
    stat = lstatSync(target);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "free" : "taken";
  }
  if (!stat.isDirectory()) return "taken";
  if (existsSync(path.join(target, ".git"))) {
    const origin = readOriginUrl(target);
    const normalized = origin === null ? null : normalizeGitRemote(origin);
    return wantedOrigin !== null && normalized === wantedOrigin ? "reuse" : "taken";
  }
  try {
    return readdirSync(target).length === 0 ? "free" : "taken";
  } catch {
    return "taken";
  }
}

/** Clones `url` into `<first effective projects root>/<name>` on THIS host. Never throws. */
export async function cloneCheckout(
  app: FastifyInstance,
  opts: { url: string; name: string; token?: string },
): Promise<CloneResult> {
  const { url, name, token } = opts;
  const root = effectiveProjectsRoots(app)[0];
  if (!root) {
    return {
      ok: false,
      reason: "no-roots",
      detail: "this host has no PROJECTS_ROOTS to clone into",
    };
  }
  if (!/^https:\/\//i.test(url)) {
    return { ok: false, reason: "failed", detail: "only https:// clone URLs are supported" };
  }
  const wantedOrigin = normalizeGitRemote(url);
  const encodedCredential = token ? Buffer.from(`x-access-token:${token}`).toString("base64") : "";
  const headerValue = token ? `AUTHORIZATION: basic ${encodedCredential}` : null;

  let resolvedRoot: string;
  try {
    resolvedRoot = path.resolve(root);
    mkdirSync(resolvedRoot, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      reason: "failed",
      detail: `cannot create ${root}: ${(err as Error).message}`,
    };
  }

  let realRoot: string;
  try {
    realRoot = realpathExistingPrefix(resolvedRoot);
  } catch {
    return { ok: false, reason: "failed", detail: "the projects root could not be resolved" };
  }

  await removeStaleCloneDirs(resolvedRoot);

  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
    const dirName = attempt === 1 ? name : `${name}-${attempt}`;
    const target = path.resolve(resolvedRoot, dirName);
    // Inline, not only in isInside(): static analysis does not see through it.
    if (!target.startsWith(resolvedRoot + path.sep)) {
      return { ok: false, reason: "failed", detail: "the clone target is outside PROJECTS_ROOTS" };
    }
    // The name is one validated segment, but a pre-planted symlink at the
    // target could still point out of the roots — check the real location.
    const temp = path.join(resolvedRoot, newCloneTempName());
    let contained: boolean;
    try {
      contained = isInside(realRoot, target) && isInside(realRoot, temp);
    } catch {
      return { ok: false, reason: "failed", detail: "the clone target could not be resolved" };
    }
    if (!contained) {
      return {
        ok: false,
        reason: "failed",
        detail: "the clone target is outside this agent's PROJECTS_ROOTS",
      };
    }

    // Checked first: an in-flight clone leaves a partial tree that reads as
    // "taken", which would send a concurrent request to `<name>-2`.
    if (isCloneBusy(LOCAL_HOST_ID, target)) {
      return {
        ok: false,
        reason: "failed",
        detail: "a clone into this directory is already running",
      };
    }
    const occupant = inspectTarget(resolvedRoot, dirName, wantedOrigin);
    if (occupant === "taken") continue;
    if (occupant === "reuse") {
      if (!(await isFinishedClone(target))) {
        return {
          ok: false,
          reason: "failed",
          detail: `${target} holds an unfinished clone (HEAD has no commit); delete that directory and retry`,
        };
      }
      return { ok: true, cwd: target, defaultBranch: await currentBranch(target), reused: true };
    }
    markCloneBusy(LOCAL_HOST_ID, target);
    markCloneBusy(LOCAL_HOST_ID, temp);
    try {
      const result = await runGitCommand(
        resolvedRoot,
        ["clone", "--", url, temp],
        headerValue,
        token ?? "",
        encodedCredential,
        GIT_CLONE_TIMEOUT_MS,
      );
      if (!result.ok) {
        return { ok: false, reason: classifyFailure(result.detail), detail: result.detail };
      }
      try {
        // rmdir and rename both refuse a non-empty directory, so whatever
        // appeared at the target meanwhile is never replaced. (Windows cannot
        // rename onto even an empty one.)
        if (existsSync(target)) rmdirSync(target);
        renameSync(temp, target);
      } catch (err) {
        return {
          ok: false,
          reason: "failed",
          detail: `cannot move the clone to ${target}: ${(err as Error).message}`,
        };
      }
      return { ok: true, cwd: target, defaultBranch: await currentBranch(target), reused: false };
    } finally {
      // Gone already after a successful rename.
      await removeTempDir(temp);
      releaseClone(LOCAL_HOST_ID, temp);
      releaseClone(LOCAL_HOST_ID, target);
    }
  }
  return {
    ok: false,
    reason: "failed",
    detail: `no free directory name for "${name}" under ${resolvedRoot}`,
  };
}

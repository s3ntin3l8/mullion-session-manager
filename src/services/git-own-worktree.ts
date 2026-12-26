// Does git, run in a folder, answer for that folder's own linked worktree?
// Task and setup worktrees live inside the project checkout, so git run in one
// that lost its `.git` answers for the MAIN checkout (#4379, #4578). Runs on
// the host that holds the folder.
import { realpathSync } from "node:fs";
import path from "node:path";
import { runGitResult } from "./git-run.js";

const GIT_TIMEOUT_MS = 10_000;

/** Symlinks resolved as far as the path exists. */
export function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    const resolved = path.resolve(p);
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realPath(parent), path.basename(resolved));
  }
}

/** A path as this host compares it: symlinks resolved, separators and (on
 * Windows) case normalised. */
export function comparable(p: string): string {
  const real = realPath(p);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** The folder, with its parent's symlinks resolved, when it is inside the
 * project's `.mullion-worktrees/`, else null. Task worktrees are nowhere else,
 * and nothing outside it is read, renamed or deleted. */
export function insideTaskWorktrees(projectCwd: string, worktreePath: string): string | null {
  const root = realPath(path.join(projectCwd, ".mullion-worktrees"));
  const folder = path.resolve(worktreePath);
  // The last part is not followed: a link in there is an entry of that folder.
  const entry = path.join(realPath(path.dirname(folder)), path.basename(folder));
  // `relative` compares as the host does (Windows ignores case). The prefix test
  // is written on the very value returned: CodeQL's js/path-injection query
  // takes that shape as a sanitizer for the fs calls that use it.
  const contained = path.resolve(root, path.relative(root, entry));
  return contained.startsWith(root + path.sep) ? contained : null;
}

export type OwnWorktreeProbe =
  | { answered: true; own: boolean }
  /** git failed (`code: null`: it did not run to its end) or said too little. */
  | { answered: false; code: number | null; stderr: string };

/** `own`: the folder is the top of a linked worktree, which keeps its git
 * directory apart from the common one. */
export async function probeOwnWorktree(folder: string): Promise<OwnWorktreeProbe> {
  const res = await runGitResult({
    cwd: folder,
    args: ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (res.code !== 0) return { answered: false, code: res.code, stderr: res.stderr.trim() };
  const [top, gitDir, commonDir] = res.stdout.split("\n").map((line) => line.trim());
  if (!top || !gitDir || !commonDir) {
    return { answered: false, code: res.code, stderr: "unexpected git output" };
  }
  const of = (p: string) => comparable(path.resolve(folder, p));
  return { answered: true, own: of(top) === of(".") && of(gitDir) !== of(commonDir) };
}

import { runGitSuccess } from "./git-run.js";
import { isSafeAbsolutePath } from "./safe-path.js";

const INIT_TIMEOUT_MS = 10_000;

/** Runs `git init --quiet` in a directory the caller just created via
 * createProjectDir. Never throws — a failed init leaves an already-valid,
 * already-persisted project pointed at a plain (non-git) directory, which
 * is a strictly better outcome than failing the whole create. Note: if
 * `cwd` sits inside an existing repository, this creates a nested repo —
 * accepted rather than guarded, since the directory was just created at
 * the user's explicit request.
 *
 * Applies the same guard as this file's sibling git-fetch.ts — a relative
 * cwd would otherwise silently resolve against this process's own cwd —
 * via the shared isSafeAbsolutePath from safe-path.ts. */
export async function runGitInit(cwd: string): Promise<{ success: boolean; error?: string }> {
  if (!isSafeAbsolutePath(cwd)) {
    return { success: false, error: "cwd must be an absolute path with no '..' segments" };
  }
  return runGitSuccess({
    cwd,
    args: ["init", "--quiet"],
    timeoutMs: INIT_TIMEOUT_MS,
    onTimeout: "native",
    capture: "none",
  });
}

import { execFile } from "node:child_process";
import path from "node:path";
import { copyWorktreeIncludeAsync } from "../hooks/worktree-include.mjs";
import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.js";

// The backend half of `.worktreeinclude` (src/hooks/worktree-include.mjs has
// the rules and the copy): a session worktree or a Dock branch preview cut by
// git-worktree.ts gets the gitignored files the project lists, copied from
// the project's MAIN checkout — not from whichever worktree the session was
// launched in, which may not have them. Runs on the host that cut the
// worktree (git-worktree.ts runs there, via /internal/git-worktree for a
// remote host), because that is where both checkouts live.
//
// Task Master's worktrees never come through here: the caller opts in
// (CreateWorktreeOptions.copyWorktreeInclude), and session-lifecycle.ts's
// worktreeIncludeAllowed refuses it for any Task Master session and its
// children — an unattended worker must not be handed the dev secrets.

/** The opt-in createWorktree/checkoutBranchWorktree take, on every backend. */
export interface WorktreeIncludeOpts {
  copyWorktreeInclude?: boolean;
}

const GIT_TIMEOUT_MS = 15_000;

/** The main checkout's root for the repository `cwd` is in (itself when it
 * is the main checkout), or `null` when there is none to copy from: not a
 * repository, or one whose git dir is not a checkout's `.git` (bare, or a
 * separate git dir). Never rejects. */
export function mainCheckoutRoot(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...GIT_NO_AUTO_GC, "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { env: gitEnv(), timeout: GIT_TIMEOUT_MS, encoding: "utf8" },
      (err, stdout) => {
        const common = err ? "" : stdout.trim();
        resolve(path.basename(common) === ".git" ? path.dirname(common) : null);
      },
    );
  });
}

/** Copies what the main checkout's `.worktreeinclude` lists into the new
 * worktree at `dest`; `cwd` is the checkout it was cut from. Best effort: a
 * worktree without the files still works, so this never rejects and never
 * changes the caller's result. Returns the entries it copied. */
export async function copyWorktreeIncludeFromMain(cwd: string, dest: string): Promise<string[]> {
  try {
    const root = await mainCheckoutRoot(cwd);
    return root === null ? [] : await copyWorktreeIncludeAsync(root, dest);
  } catch {
    return [];
  }
}

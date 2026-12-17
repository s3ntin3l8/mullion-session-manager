import { GIT_FETCH_TIMEOUT_MS, runGitCommand, runGitSuccess } from "./git-run.js";
import { isSafeAbsolutePath } from "./safe-path.js";

// B9 — every other git helper in this file's sibling group (git-status.ts,
// git-refs.ts, git-worktree.ts, git-branch-delete.ts, git-ignore.ts,
// git-remote.ts) checks this before ever reaching a `git -C <cwd>` spawn;
// this file was the one exception, so a relative `cwd` would silently
// resolve against this process's own cwd and fetch the wrong repo. It
// applies the same absolute-path + no-".."-segment guard as those siblings —
// the shared isSafeAbsolutePath from safe-path.ts, which is where that guard
// now lives for every caller.
export async function runGitFetch(
  cwd: string,
  token?: string,
  timeoutMs: number = GIT_FETCH_TIMEOUT_MS,
): Promise<{ success: boolean; error?: string; timedOut?: true }> {
  if (!isSafeAbsolutePath(cwd)) {
    return { success: false, error: "cwd must be an absolute path with no '..' segments" };
  }
  if (token) {
    // Same http.extraHeader + redact() plumbing as push/clone: the token rides
    // argv for this one invocation, never `.git/config`, and is stripped from
    // the returned error.
    const encodedCredential = Buffer.from(`x-access-token:${token}`).toString("base64");
    const result = await runGitCommand(
      cwd,
      ["fetch", "--quiet", "--prune"],
      `AUTHORIZATION: basic ${encodedCredential}`,
      token,
      encodedCredential,
      timeoutMs,
    );
    return result.ok
      ? { success: true }
      : {
          success: false,
          error: result.detail,
          ...(result.timedOut ? { timedOut: true as const } : {}),
        };
  }
  return runGitSuccess({
    cwd,
    args: ["fetch", "--quiet", "--prune"],
    timeoutMs,
    onTimeout: "native",
    capture: "none",
  });
}

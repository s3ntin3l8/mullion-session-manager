// Task -> PR promotion push (Phase 6 Task Master, 6.7/#220) — this repo's
// first `git push`. Shells out (no Git-Data/Contents API round-trip to
// recreate a branch that already exists, committed, in the worktree) using
// the same spawn + gitEnv() + never-reject `runGit`-shaped helper as
// git-worktree.ts's own git calls.
//
// Credential: passed for this single invocation via `-c
// http.extraHeader=...` on argv, never by rewriting the remote URL — a
// token embedded in `.git/config` (e.g. `https://<token>@github.com/...`)
// persists on disk for every future git operation in that checkout,
// including ones a human might run by hand later. `http.extraHeader` is an
// http(s)-transport-only mechanism; an origin configured over ssh ignores
// it entirely and falls back to whatever ssh key is already set up for
// that host, which may or may not have push access — a known limitation of
// this approach, not a bug (this repo's own `origin` is https, and so is
// the vast majority of GitHub remotes Mullion connects to via a PAT/OAuth
// token in the first place).
//
// Security note (explicit callout per this PR's own plan): the header
// value is on argv, which means a `ps`/`/proc` listing on the SAME host
// during the push's brief lifetime could observe it — the same exposure
// every other argv-credentialed CLI tool on a shared host already has (git
// itself has no `--extra-header-from-stdin` equivalent). What THIS module
// guarantees is narrower and enforced by git-run.ts's redact(): the token
// never appears in anything this module logs, throws, or returns — every
// error message is built from git's own stderr with the token string
// stripped out first.
//
// `--no-verify`: a plain `git push` runs the TARGET repo's own `pre-push`
// hook synchronously inside this Fastify request handler. Observed in
// production (task 213765/#722's investigation): a repo whose pre-push hook
// runs `go test -race` plus a networked `go install .../govulncheck` takes
// minutes, not the `GIT_TIMEOUT_MS` below — every promotion push into that
// repo timed out, permanently. The commit being pushed already passed its
// own pre-COMMIT hooks in the agent's worktree before this ever runs; CI on
// the resulting PR is the real gate. A repo's arbitrary, potentially
// multi-minute pre-push suite is not something a synchronous HTTP handler
// can support running, so this skips it unconditionally rather than trying
// to bound it.
//
// Known gap this doesn't cover (independent review): a repo using Git LFS
// relies on its OWN `pre-push` hook (`git lfs pre-push`) to actually upload
// LFS objects — `--no-verify` skips that too, so a promoted branch's LFS
// pointers can reference objects that were never uploaded. "CI on the PR is
// the real gate" doesn't hold here; CI can't recover an object this push
// never sent. No Task Master target repo uses LFS today — if one starts to,
// this needs its own fix (e.g. an explicit `git lfs push` before the
// `--no-verify` push), not a blanket workaround.
//
// Force-with-lease (task 258971's investigation): a worker that amends or
// rebases a commit it already ended a turn on rewrites history on a branch
// Mullion has already pushed — the plain push this file used to always run
// then rejects every subsequent attempt non-fast-forward, forever, since
// nothing else in the auto-return path ever un-sticks it. A rewrite of the
// worker's own commits on a `mullion/task-*` branch is therefore expected, not
// a hazard to block — `pushBranch` below force-pushes with a lease whenever
// `branch` matches that prefix, and pushes normally otherwise (a hand-made or
// promoted-session branch a human owns).
//
// The branch is fetched immediately before the push: nothing in the
// auto-return path fetches on its own, and a stale remote-tracking ref would
// make the lease reject a push it should allow. The lease then names the
// fetched sha explicitly, so a later fetch in the shared clone cannot move it
// to a commit nobody examined. If the branch doesn't exist on the remote yet
// (first push) the fetch fails, and the bare `--force-with-lease=<branch>` git
// treats as an ordinary push is used instead (verified).
//
// Commits from someone else (#4409): people do push to a task's pull request
// branch, and a lease taken on a fresh fetch would let the next round's push
// delete their commit. So before pushing, git-push-foreign.ts lists the remote
// commits the worktree never had. A remote commit is accounted for when the
// local branch's reflog reaches it (amended, rebased or reset away), when it
// is patch-equivalent to a local one, when it is on the default branch, or
// when it is a plain merge of the default branch. Anything else, or a
// comparison that fails, stops the push with `foreignRemoteCommits`. A failed
// fetch pushes as before, under the bare lease.
//
// Behind the remote (#4326): the lease cannot tell a rewrite from a branch
// that is merely behind, since both match the sha just fetched. GitHub can
// move a PR branch without the worktree following (its "Update branch"
// button, Mullion's own blocker sweep), and pushing the older tip would
// discard the reviewed and tested head. So when the local branch is a strict
// ancestor of the fetched one, nothing is pushed and the result says
// `behindRemote` — unless the remote sha was once the local branch's own tip
// (per its reflog), which means the worker dropped a commit on purpose and
// that rewind is still delivered. An unreadable or empty reflog counts as
// "never was". A failed fetch or ancestry check pushes as before.
import { runGitCommand } from "./git-run.js";
import { compareWithRemote } from "./git-push-foreign.js";
import { isPlainBranchName } from "./git-refs.js";

// 120s, not 30s: sized for a real push over a slow link now that
// `--no-verify` means the timeout is no longer also budget for an arbitrary
// repo's pre-push hook.
const GIT_TIMEOUT_MS = 120_000;

// Separate, shorter timeout for the pre-push fetch — a plain `git fetch` of
// one branch never runs a repo's arbitrary hooks, so there's no pre-push-hook
// analog to budget for here.
const GIT_FETCH_TIMEOUT_MS = 30_000;

// Mullion only ever creates and pushes branches under this prefix (see
// task-promote.ts/git-worktree.ts) — forcing a push on anything else would
// mean overwriting a hand-made or promoted-session branch a human owns.
export const TASK_BRANCH_PREFIX = "mullion/task-";

export interface ComparedPush {
  expectedRemoteSha: string;
  sourceSha: string;
}

export interface PushResult {
  ok: boolean;
  /** Redacted — safe to log or return in an HTTP error body. Only set when
   * `!ok`. */
  detail?: string;
  /** Nothing was pushed: the local branch is only behind the remote one, so
   * the remote already has every local commit (see this file's header). Absent
   * from an agent build that predates it. */
  behindRemote?: boolean;
  /** The commit a task branch's push left on the remote. Absent after a failed
   * push, for other branches, and from an agent build that predates it. */
  pushedSha?: string;
  /** Nothing was pushed: the remote branch holds commits the local one never
   * had (empty when the two could not be compared). Only with `ok: false`.
   * Absent from an agent build that predates it. */
  foreignRemoteCommits?: string[];
  /** The remote tip those commits were found on. */
  remoteHeadSha?: string;
}

/** True when the local branch is a strict ancestor of the fetched remote one
 * and never had the remote sha as its tip — see this file's header. */
async function isOnlyBehindRemote(
  cwd: string,
  branch: string,
  token: string,
  encodedCredential: string,
): Promise<boolean> {
  const read = (args: string[]) =>
    runGitCommand(cwd, args, null, token, encodedCredential, GIT_FETCH_TIMEOUT_MS);
  const localRef = `refs/heads/${branch}`;
  const tips = await read(["rev-parse", localRef, `refs/remotes/origin/${branch}`]);
  if (!tips.ok) return false;
  const [local, remote] = tips.stdout.trim().split(/\s+/);
  if (!local || !remote || local === remote) return false;
  if (!(await read(["merge-base", "--is-ancestor", local, remote])).ok) return false;
  const reflog = await read(["log", "-g", "--no-show-signature", "--format=%H", localRef, "--"]);
  return !(reflog.ok && reflog.stdout.split(/\s+/).includes(remote));
}

/**
 * Pushes `branch` from `cwd` to `origin`, setting upstream tracking
 * (`-u`) — idempotent to call on a branch that's already fully pushed
 * (`git push` reports "Everything up-to-date" and exits 0), so callers
 * don't need to separately detect "has this been pushed before."
 *
 * For a `mullion/task-*` branch (the only ones Mullion ever pushes to,
 * outside a human's own promoted-session branch), fetches the branch first
 * and force-pushes with a `--force-with-lease` naming the fetched sha, so a
 * rewritten task branch can still be delivered; a task branch that is only
 * behind the remote one is left unpushed (`behindRemote`), and so is one whose
 * remote holds commits it never had (`foreignRemoteCommits`). Any other branch
 * is pushed exactly as before, never forced.
 *
 * Never throws. Every failure path (spawn error, non-zero exit, timeout)
 * resolves `{ ok: false, detail }` with `detail` already redacted of the
 * token — see this file's header comment on the argv-visibility caveat
 * this does NOT cover.
 */
export async function pushBranch(
  cwd: string,
  branch: string,
  token: string,
  compared?: ComparedPush,
): Promise<PushResult> {
  const encodedCredential = Buffer.from(`x-access-token:${token}`).toString("base64");
  const headerValue = `AUTHORIZATION: basic ${encodedCredential}`;
  const forceable = branch.startsWith(TASK_BRANCH_PREFIX);

  if (compared && (!forceable || !isPlainBranchName(branch))) {
    return { ok: false, detail: "A compared push requires a Mullion task branch" };
  }

  // The sha the lease names; null keeps git's own tracking ref.
  let examined: string | null = null;
  if (forceable && !compared) {
    // Best-effort — freshens refs/remotes/origin/<branch> so the
    // --force-with-lease below reads a value we just confirmed, not
    // whatever this worktree's own tracking ref happened to hold. A
    // failure here (network blip, or the branch genuinely doesn't exist on
    // the remote yet) just means the lease falls back to whatever's
    // already local — see this file's header comment for why that's still
    // never worse than not fetching at all.
    const fetched = await runGitCommand(
      cwd,
      ["fetch", "--quiet", "origin", branch],
      headerValue,
      token,
      encodedCredential,
      GIT_FETCH_TIMEOUT_MS,
    );
    if (fetched.ok) {
      if (await isOnlyBehindRemote(cwd, branch, token, encodedCredential)) {
        return { ok: true, behindRemote: true };
      }
      const { foreign, remoteSha } = await compareWithRemote(
        cwd,
        branch,
        headerValue,
        token,
        encodedCredential,
      );
      if (foreign) {
        return {
          ok: false,
          detail: foreign.detail,
          foreignRemoteCommits: foreign.shas,
          remoteHeadSha: foreign.remoteSha,
        };
      }
      examined = remoteSha;
    }
  }

  // The destination is always spelled out: with a bare branch name, git takes it
  // from the clone's own config (`remote.origin.push`, `push.default`), which an
  // agent can write.
  // Pin both ends of a compared push. Refreshing the lease could accept a
  // human push since the comparison, and sending the branch ref could pick
  // up a worker commit whose tree was never compared.
  const ref = `refs/heads/${branch}`;
  const pushArgs = compared
    ? [
        "push",
        "--no-verify",
        `--force-with-lease=${ref}:${compared.expectedRemoteSha}`,
        "origin",
        `${compared.sourceSha}:${ref}`,
      ]
    : ["push", "--no-verify", "-u", "origin", `${ref}:${ref}`];
  if (forceable && !compared) {
    const lease = examined ? `${branch}:${examined}` : branch;
    pushArgs.splice(1, 0, `--force-with-lease=${lease}`);
  }

  const result = await runGitCommand(
    cwd,
    pushArgs,
    headerValue,
    token,
    encodedCredential,
    GIT_TIMEOUT_MS,
  );
  if (!result.ok) return { ok: false, detail: result.detail };
  if (compared) return { ok: true, pushedSha: compared.sourceSha };
  if (!forceable) return { ok: true };
  // git moves the tracking ref to exactly what it pushed; the local branch may
  // have gained a commit since.
  const tracked = await runGitCommand(
    cwd,
    ["rev-parse", "--verify", `refs/remotes/origin/${branch}`],
    null,
    token,
    encodedCredential,
    GIT_FETCH_TIMEOUT_MS,
  );
  return tracked.ok ? { ok: true, pushedSha: tracked.stdout.trim() } : { ok: true };
}

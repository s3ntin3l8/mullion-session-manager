import { existsSync } from "node:fs";
import path from "node:path";
import { runGit as runGitOutcome, runGitStdout } from "./git-run.js";
import { isSafeAbsolutePath } from "./safe-path.js";
import { isGitRepo } from "./git-status.js";
// GitBranchInfo/GitWorktreeInfo now physically live in src/shared/types.ts
// (hand-mirrored 1:1 on the frontend — see frontend/src/api.ts's own
// re-export). Re-exported below so every existing backend importer of this
// module keeps working unchanged.
import type {
  GitBranchInfo,
  GitWorktreeInfo,
  GitBranchCommit,
  GitBranchDetail,
} from "../shared/types.js";
export type { GitBranchCommit, GitBranchDetail } from "../shared/types.js";

export type { GitBranchInfo, GitWorktreeInfo };

// Branch + worktree enumeration for Source Control (issue #162's "worktree
// awareness" half): the repo's first `git branch`/`git worktree list`-style
// calls — everything else that reads git state (git-status.ts, git-branch.ts,
// git-worktree.ts) resolves only the *current* branch of the project root.
// Same conventions as those siblings: `spawn` with an argv array (never a
// shell string), stdout captured on `'close'` (not `'exit'` — see
// git-status.ts's own comment on that race), best-effort and never throws —
// a missing/non-repo cwd or a failed `git` call is just "nothing to show"
// (null), not an error. Deliberately fetched on demand (Source Control open) rather
// than on the sidebar's 4s live-refresh tick — branch/worktree lists change
// far less often than working-tree status and cost more to enumerate.
//
// This file keeps its own `.git`-existence check rather than importing
// git-status.ts's — every file in this group (git-status.ts, git-branch.ts,
// git-worktree.ts) already duplicates that check rather than sharing it, so
// this follows the established pattern instead of introducing a new
// cross-file dependency. The absolute-path + no-".."-segment guard is NOT
// duplicated any more: it is the shared isSafeAbsolutePath from safe-path.ts
// (issue #3691), which is what this whole group uses now.

export const GIT_TIMEOUT_MS = 10_000;

/** Runs `git -C <cwd> <args>`. Resolves `null` on any non-zero exit, spawn
 * error, or timeout. */
function runGit(cwd: string, args: string[]): Promise<string | null> {
  return runGitStdout({ cwd, args, timeoutMs: GIT_TIMEOUT_MS, capture: "stdout" });
}

/** Parses `%(upstream:track)`'s bracketed form into ahead/behind/gone —
 * shared by `listBranches` below. Verified against a real repo (see
 * git-refs.test.ts): "[ahead 3, behind 1]", "[behind 4]", "[gone]", or
 * empty (up to date or no upstream at all). */
function parseUpstreamTrack(
  track: string,
): Pick<GitBranchInfo, "ahead" | "behind" | "upstreamGone"> {
  if (track === "[gone]") return { upstreamGone: true };
  const result: Pick<GitBranchInfo, "ahead" | "behind" | "upstreamGone"> = {};
  const aheadMatch = track.match(/ahead (\d+)/);
  const behindMatch = track.match(/behind (\d+)/);
  if (aheadMatch) result.ahead = Number(aheadMatch[1]);
  if (behindMatch) result.behind = Number(behindMatch[1]);
  return result;
}

/** Local branches whose tip no remote-tracking ref has, i.e. that hold
 * unpushed commits (a tip reachable from a remote implies all its ancestors
 * are). `[gone]` drops the ahead count, so an upstream deleted while the
 * branch still had unpushed work must not read as "done". One spawn for all
 * branches; `null` (unreadable) is the caller's cue to fail closed. */
async function branchesWithUnpushedTips(cwd: string): Promise<Set<string> | null> {
  const out = await runGit(cwd, [
    "log",
    "--branches",
    "--not",
    "--remotes",
    "--decorate-refs=refs/heads/",
    "--format=%D",
  ]);
  if (out === null) return null;
  const names = new Set<string>();
  for (const line of out.split("\n")) {
    for (const ref of line.split(", ")) {
      const name = ref.replace(/^HEAD -> /, "").trim();
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * Lists local branches (`git for-each-ref refs/heads`), marking whichever one
 * HEAD points at, plus the free upstream/ahead/behind/relative-date
 * enrichment fields (issue #442 — see GitBranchInfo's own doc comment).
 * Still exactly **one** `for-each-ref` spawn regardless of `opts.detail` —
 * `store.ts`'s `refreshGitRefs` calls this for every project on every 15th
 * live-refresh tick (~60s), so cost per project per minute matters (the
 * plan's own framing). Returns `null` when `cwd` isn't a git repo or `git`
 * itself fails; never throws. Never caches — same "don't amplify a
 * transient failure" lesson as git-status.ts (#160): a caller polling this
 * on an explicit refresh should see a fresh failure resolve on its own next
 * time, not a stale cached null.
 *
 * `opts.detail` (issue #442) additionally computes `isMerged` per branch —
 * 1-3 spawns to resolve the default base ref (never `resolveDefaultBaseRef`
 * itself, which runs `git fetch origin` first; a no-fetch fallback chain is
 * shared via `resolveDefaultBaseRefNoFetch` below) plus one `git branch
 * --merged <base>` call. Set only by Source Control's explicit fetch
 * (`?detail=1` on the route), never by the unconditional poll above.
 */
export async function listBranches(
  cwd: string,
  opts?: { detail?: boolean },
): Promise<GitBranchInfo[] | null> {
  if (!isSafeAbsolutePath(cwd) || !existsSync(path.join(cwd, ".git"))) return null;

  const output = await runGit(cwd, [
    "for-each-ref",
    "--format=%(HEAD)%09%(refname:short)%09%(upstream:short)%09%(upstream:track)%09%(committerdate:relative)%09%(objectname)",
    "refs/heads",
  ]);
  if (output === null) return null;

  const branches: GitBranchInfo[] = output
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [head, name, upstream, track, relative, sha] = line.split("\t");
      const info: GitBranchInfo = { name: name ?? "", isCurrent: head === "*" };
      if (upstream) info.upstream = upstream;
      if (track) Object.assign(info, parseUpstreamTrack(track));
      if (relative) info.lastCommitRelative = relative;
      if (sha) info.sha = sha;
      return info;
    })
    .filter((branch) => branch.name.length > 0);

  if (opts?.detail) {
    const base = await resolveDefaultBaseRefNoFetch(cwd);
    // A chain that falls through to HEAD means no remote is configured —
    // suppress isMerged entirely rather than report a misleading "merged
    // into whatever branch you're standing on" (see GitBranchInfo's doc
    // comment).
    if (base !== "HEAD") {
      const merged = await runGit(cwd, ["branch", "--merged", base, "--format=%(refname:short)"]);
      if (merged !== null) {
        const mergedNames = new Set(
          merged
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        );
        const defaultBranchName = base.replace(/^refs\/remotes\//, "").replace(/^origin\//, "");
        const unpushed = branches.some((b) => b.upstreamGone && !mergedNames.has(b.name))
          ? await branchesWithUnpushedTips(cwd)
          : new Set<string>();
        for (const branch of branches) {
          branch.isMerged = branch.name !== defaultBranchName && mergedNames.has(branch.name);
          if (branch.name === defaultBranchName) continue;
          if (branch.isMerged) branch.mergeState = "ancestor";
          else if (branch.upstreamGone && unpushed && !unpushed.has(branch.name)) {
            branch.mergeState = "upstream-gone";
          }
        }
      }
    }
  }

  return branches;
}

/**
 * Lists remote-tracking branches (`git for-each-ref refs/remotes`), for the
 * base-ref picker issue #271's promote/launcher-toggle flows offer (the
 * roadmap's "not one hardcoded rule" note — a human present may want to
 * branch off a remote branch, not just a local one). Kept separate from
 * `listBranches` rather than folding into it: Source Control's own "Branches"
 * section already renders `listBranches`' result unchanged, and merging
 * remotes into that shape would silently change what it displays. Drops
 * symbolic refs such as `origin/HEAD` (which `%(refname:short)` would print
 * as a bare `origin`, hence the full ref name). Returns `null` when `cwd`
 * isn't a git repo or `git` itself fails; never throws.
 */
export async function listRemoteBranches(cwd: string): Promise<string[] | null> {
  if (!isSafeAbsolutePath(cwd) || !existsSync(path.join(cwd, ".git"))) return null;

  const output = await runGit(cwd, [
    "for-each-ref",
    "--format=%(refname)%09%(symref)",
    "refs/remotes",
  ]);
  if (output === null) return null;

  return output
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([ref, symref]) => ref && !symref)
    .map(([ref]) => ref.slice("refs/remotes/".length));
}

/**
 * Resolves the ref a Task Master claim (issue #216) should branch its
 * worktree from, when there's no human present to pick one via the
 * interactive base-ref picker (issue #271's `listRemoteBranches`) — the
 * roadmap's "branch from origin/<default> for the autonomous case" rule.
 * Best-effort `git fetch origin` first so `origin/HEAD`/`origin/main` are
 * current before resolving (origin/HEAD is only written at clone time, so a
 * long-lived checkout's copy can otherwise be stale or entirely absent).
 * Falls back through `origin/main` -> `origin/master` -> `HEAD` if the
 * symbolic ref can't be resolved. Never throws; always returns a usable ref
 * string (worst case `"HEAD"`, which `git worktree add -b <branch> <path>
 * HEAD` always accepts for a repo with at least one commit).
 */
/**
 * The fallback chain shared by `resolveDefaultBaseRef` below and
 * `listBranches`' `isMerged` enrichment (issue #442):
 * `symbolic-ref refs/remotes/origin/HEAD` -> `origin/main` -> `origin/master`
 * -> `HEAD`. Deliberately does NOT fetch — see `resolveDefaultBaseRef`'s own
 * doc comment for why a network round-trip on every call would be wrong for
 * `listBranches`' on-panel-open caller. Assumes `cwd` has already been
 * validated (`isSafeAbsolutePath` + `.git` exists) by the caller.
 */
export async function resolveDefaultBaseRefNoFetch(cwd: string): Promise<string> {
  const symbolic = await runGit(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  const remotePrefix = "refs/remotes/";
  if (symbolic) {
    const trimmed = symbolic.trim();
    if (trimmed.startsWith(remotePrefix)) {
      const target = trimmed.slice(remotePrefix.length);
      // Hermes review, PR #695 — unlike the origin/main|origin/master
      // candidates below, `symbolic-ref` alone doesn't confirm `target`
      // still resolves to a real commit: a stale clone whose upstream
      // default branch was renamed/deleted leaves a dangling
      // `refs/remotes/origin/HEAD` pointing at a ref that no longer exists
      // locally. Verify before trusting it as the picker default — an
      // unusable ref here would otherwise reach `git worktree add -b …
      // <target>` and fail promote/the launcher's worktree toggle outright,
      // instead of falling through to the same origin/main|origin/master
      // check every other candidate already gets.
      const verified = await runGit(cwd, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${target}^{commit}`,
      ]);
      if (verified !== null) return target;
    }
  }

  for (const candidate of ["origin/main", "origin/master"]) {
    const verified = await runGit(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${candidate}^{commit}`,
    ]);
    if (verified !== null) return candidate;
  }

  return "HEAD";
}

/** How long a fetch of origin may run (the base-ref route's worst case is built on it). */
export const FETCH_ORIGIN_TIMEOUT_MS = 30_000;
const FETCH_ERROR_MAX = 200;

/** Replaces the userinfo of any scheme://userinfo@host URL with `[redacted]`. */
function redactUserinfo(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
}

/** The last non-empty stderr line, userinfo-redacted and length-capped. */
export function summarizeFetchFailure(
  out: { stderr: string; code: number | null; timedOut: boolean; spawnError: Error | null },
  timeoutMs: number,
): string {
  if (out.timedOut) return `timed out after ${timeoutMs / 1000} s`;
  const lines = (out.spawnError ? String(out.spawnError) : out.stderr)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const last = lines[lines.length - 1] ?? `git fetch exited with code ${out.code ?? "unknown"}`;
  const safe = redactUserinfo(last);
  return safe.length > FETCH_ERROR_MAX ? `${safe.slice(0, FETCH_ERROR_MAX - 1)}…` : safe;
}

/** The clone's default branch name on origin, when it is known locally. */
async function knownDefaultBranch(cwd: string): Promise<string | null> {
  const ref = await resolveDefaultBaseRefNoFetch(cwd);
  if (!ref.startsWith("origin/")) return null;
  const branch = ref.slice("origin/".length);
  return isPlainBranchName(branch) ? branch : null;
}

/**
 * Fetches origin so the default branch's remote-tracking ref is current. When
 * the default branch is known it fetches only that branch (one large,
 * force-pushed side branch must not make the base ref unfetchable); when it is
 * unknown, or no longer exists on origin, it falls back to the full
 * `git fetch origin`. A clone with no `origin` reads as fetched. Never throws.
 */
export async function fetchOriginDefaultBranch(
  cwd: string,
  timeoutMs: number = FETCH_ORIGIN_TIMEOUT_MS,
): Promise<{ fetched: boolean; fetchError?: string }> {
  const fetch = (extra: string[]) =>
    runGitOutcome({
      cwd,
      args: ["fetch", "origin", "--quiet", ...extra],
      timeoutMs,
      capture: "stdout+stderr",
    });
  const branch = await knownDefaultBranch(cwd);
  let out = branch
    ? await fetch([`+refs/heads/${branch}:refs/remotes/origin/${branch}`])
    : await fetch([]);
  if (branch && out.code !== 0 && !out.timedOut && /couldn't find remote ref/i.test(out.stderr)) {
    out = await fetch([]);
  }
  if (out.code === 0 && !out.timedOut && !out.spawnError) return { fetched: true };
  // A clone with no `origin` has nothing to be stale against.
  const originUrl = await runGit(cwd, ["config", "--get", "remote.origin.url"]);
  if (originUrl === null) return { fetched: true };
  return { fetched: false, fetchError: summarizeFetchFailure(out, timeoutMs) };
}

export async function resolveDefaultBaseRefWithFetch(
  cwd: string,
): Promise<{ ref: string; fetched: boolean; fetchError?: string }> {
  // Nothing to fetch (not a repo): not a fetch failure, so `fetched` stays true.
  // The repo probe goes through git rather than `existsSync(path.join(cwd,
  // ".git"))`: `cwd` is the same already-validated value, and a git probe
  // keeps this a spawn-cwd use instead of a filesystem-path sink.
  if (!isSafeAbsolutePath(cwd) || (await runGit(cwd, ["rev-parse", "--git-dir"])) === null) {
    return { ref: "HEAD", fetched: true };
  }

  // Best-effort freshness: a fetch failure (offline, no remote) just means the
  // candidates below resolve against whatever the repo already has locally. The
  // outcome is reported as `fetched` (and why, as `fetchError`) so the
  // task-claim path can refuse to cut a worktree from a possibly stale base.
  const { fetched, fetchError } = await fetchOriginDefaultBranch(cwd);
  const ref = await resolveDefaultBaseRefNoFetch(cwd);
  return fetchError === undefined ? { ref, fetched } : { ref, fetched, fetchError };
}

export async function resolveDefaultBaseRef(cwd: string): Promise<string> {
  return (await resolveDefaultBaseRefWithFetch(cwd)).ref;
}

/**
 * The `/api/projects/:id/git-branches` route's variant for the promote and
 * launcher base-ref pickers (issue #271 follow-up): same no-fetch chain as
 * `resolveDefaultBaseRefNoFetch` (this route is on the sidebar's 60s
 * background poll, so a `git fetch` per call is wrong here too — see that
 * function's own doc comment), but returns `null` instead of the literal
 * `"HEAD"` fallback. `"HEAD"` is a fine worktree-creation argument (git
 * always accepts it) but a bad UI default: it isn't a real ref a human would
 * recognize, and surfacing it would prepend an unfamiliar "HEAD" entry to
 * the base-ref dropdown and preselect it. `null` lets callers fall back to
 * the current branch instead, exactly like a repo with no `origin` at all
 * (there's no meaningful way to distinguish "no remote" from "remote
 * present but nothing resolved" here, and callers don't need to).
 */
export async function resolveDefaultBaseRefForPicker(cwd: string): Promise<string | null> {
  // CodeQL's js/path-injection flags the existsSync call below since `cwd`
  // traces back to request.body — the same "real mitigation, not a
  // CodeQL-recognized sanitizer shape" situation this file's own
  // resolveDefaultBaseRef/resolveCommitSha (and git-worktree.ts's/
  // git-branch-delete.ts's own isSafeAbsolutePath-gated calls) already rely
  // on for this identical query. Dismissed in GHAS as a false positive
  // rather than reshaping already-verified-safe code to chase a query that
  // doesn't model manual containment checks as sanitizers (this repo's
  // codeql.yml has no follow-up step to turn an in-line `codeql[...]`
  // suppression annotation into an actual Security-tab dismissal, so the
  // dismissal happens via the API/UI instead — see git-worktree.ts's own
  // note on this exact pattern).
  if (!isSafeAbsolutePath(cwd) || !existsSync(path.join(cwd, ".git"))) return null;
  const resolved = await resolveDefaultBaseRefNoFetch(cwd);
  return resolved === "HEAD" ? null : resolved;
}

/**
 * Resolves `ref` to a commit SHA against `cwd` (`git rev-parse --verify`).
 * Used to pin a symbolic ref (e.g. `resolveDefaultBaseRef`'s
 * `"origin/main"`) to a fixed point in time — the ref itself keeps moving,
 * the SHA doesn't. Returns `null` rather than throwing on any failure
 * (unresolvable ref, non-repo cwd, git error), matching this file's
 * best-effort posture.
 */
export async function resolveCommitSha(cwd: string, ref: string): Promise<string | null> {
  if (!isSafeAbsolutePath(cwd)) return null;
  // Use the checkout's .git directory or gitfile to prevent parent discovery.
  const sha = await runGit(cwd, [
    "--git-dir=.git",
    "rev-parse",
    "--verify",
    "--quiet",
    `${ref}^{commit}`,
  ]);
  return sha ? sha.trim() : null;
}

/**
 * True when `commit` is reachable from `base` (`git merge-base --is-ancestor`),
 * i.e. nothing in it is missing from `base`. Any failure (unresolvable ref,
 * non-repo cwd, git error) is `false`: callers use this to decide something is
 * safe to throw away, so "couldn't tell" must read as "no".
 */
export async function isAncestorOf(cwd: string, commit: string, base: string): Promise<boolean> {
  if (!isSafeAbsolutePath(cwd)) return false;
  return (
    (await runGit(cwd, ["--git-dir=.git", "merge-base", "--is-ancestor", commit, base])) !== null
  );
}

/** Resolve the tree object of a pinned commit. A missing tree fails closed. */
export async function resolveTreeSha(cwd: string, commit: string): Promise<string | null> {
  if (!isSafeAbsolutePath(cwd)) return null;
  // Bind the lookup to the checkout's .git directory or gitfile so Git
  // cannot discover and read a parent repository.
  const tree = await runGit(cwd, [
    "--git-dir=.git",
    "--no-replace-objects",
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${commit}^{tree}`,
  ]);
  return tree?.trim() || null;
}

/** Parses `git worktree list --porcelain`'s blank-line-separated blocks. The
 * main worktree (the repo's original checkout, where `.git` is a real
 * directory rather than a redirect file) is always listed first. */
function parseWorktreePorcelain(output: string): GitWorktreeInfo[] {
  return output
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map((block, index) => {
      let worktreePath = "";
      let branch: string | null = null;
      for (const line of block.split("\n")) {
        if (line.startsWith("worktree ")) {
          worktreePath = line.slice("worktree ".length).trim();
        } else if (line.startsWith("branch ")) {
          const ref = line.slice("branch ".length).trim();
          branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
        }
        // A "detached" or "bare" line (no "branch" line at all) leaves
        // `branch` at its `null` default — both are "no branch" cases here.
      }
      return { path: worktreePath, branch, isMain: index === 0 };
    })
    .filter((worktree) => worktree.path.length > 0);
}

/**
 * The root of the git work tree that contains `cwd` (a worktree's own root
 * for a linked worktree), or `null` when `cwd` is not inside one, is not a
 * safe absolute path, or `git` fails. Unlike `isGitRepo` this also accepts a
 * subdirectory (`.wt/feat-x/src`), which has no `.git` of its own. Never throws.
 */
export async function resolveRepoRoot(cwd: string): Promise<string | null> {
  if (!isSafeAbsolutePath(cwd)) return null;
  const out = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  const top = out?.trim();
  return top ? top : null;
}

/**
 * Lists all worktrees for the repo at `cwd` (`git worktree list --porcelain`)
 * — the repo's main checkout plus any linked worktrees, whoever created them
 * (Mullion, a coding agent's own worktree management, or a manual `git
 * worktree add`). Returns `null` when `cwd` isn't a git repo or `git` itself
 * fails; never throws.
 */
export async function listWorktrees(
  cwd: string,
  opts?: { fromSubdirectory?: boolean },
): Promise<GitWorktreeInfo[] | null> {
  if (!isSafeAbsolutePath(cwd)) return null;
  // From a subdirectory, git's own discovery decides: the command below fails
  // outside a repository.
  if (!opts?.fromSubdirectory && !isGitRepo(cwd)) return null;

  const output = await runGit(cwd, ["worktree", "list", "--porcelain"]);
  if (output === null) return null;

  return parseWorktreePorcelain(output);
}

/** True when `candidate` IS one of `worktreePaths`, or is nested below one
 * of them — never a bare string-prefix compare (`/repo-2` must not match a
 * `worktreePaths` entry of `/repo`). The comparison is `rules.relative`, with
 * the path rules of the host the paths are on: it normalizes both sides (a
 * trailing slash still matches), and `path.win32` also ignores case and takes
 * either separator. Pass those rules for a path on another host; the default is
 * this process's own.
 *
 * Known, accepted tradeoff (flagged in review — see PR #335): a `candidate`
 * inside a git SUBMODULE of one of these worktrees has its own separate
 * repository root (callers pass the candidate's repo root, or a path that
 * passed `isGitRepo`) but that root is never itself one of `git worktree
 * list`'s own entries, so it's rejected here and falls
 * back to the session's static cwd rather than showing the submodule's own
 * branch. Treating a submodule as "this project's own repo" for
 * branch-tracking purposes would be the wrong call anyway — it's a distinct
 * repository with its own independent branch/HEAD — so this is the correct
 * side to fail on, not just an unhandled gap. */
export function isWithinAnyWorktree(
  candidate: string,
  worktreePaths: string[],
  /** The path rules of the host the paths are on; this process's by default. */
  rules: typeof path.posix = path,
): boolean {
  return worktreePaths.some((worktreePath) => {
    const rel = rules.relative(worktreePath, candidate);
    return rel !== ".." && !rel.startsWith(".." + rules.sep) && !rules.isAbsolute(rel);
  });
}

const MAX_UNIQUE_COMMITS = 50;

/** The one branch-name validator (also used by `deleteBranch`): no flags,
 * globs, revision syntax, whitespace, `..` or control bytes may reach a git
 * argv or ref pattern. */
export function isPlainBranchName(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  if (name.startsWith("-") || name.includes("..")) return false;
  if (/\s/.test(name) || /[*?[~^:\\]/.test(name)) return false;
  // eslint-disable-next-line no-control-regex -- deliberately matching raw control bytes
  return !/[\x00-\x1f\x7f]/.test(name);
}

function parseBranchCommits(output: string): GitBranchCommit[] {
  return output
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [sha, time, author, ...subject] = line.split("\t");
      return {
        sha: sha ?? "",
        time: Number(time) || 0,
        author: author ?? "",
        subject: subject.join("\t"),
      };
    })
    .filter((commit) => commit.sha.length > 0);
}

/** Left/right counts from `rev-list --left-right --count a...b`. */
async function countAheadBehind(
  cwd: string,
  base: string,
  tip: string,
): Promise<{ ahead: number; behind: number } | null> {
  const out = await runGit(cwd, ["rev-list", "--left-right", "--count", `${base}...${tip}`]);
  if (out === null) return null;
  const [behind, ahead] = out.trim().split(/\s+/).map(Number);
  return Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead, behind } : null;
}

/**
 * Drilldown for one local branch: where it stands against its upstream and
 * the default base, and the commits only it has. `null` for a non-repo, an
 * unsafe name, or a branch that doesn't exist. Local spawns only, no network.
 */
export async function getBranchDetail(cwd: string, name: string): Promise<GitBranchDetail | null> {
  if (!isSafeAbsolutePath(cwd) || !existsSync(path.join(cwd, ".git"))) return null;
  if (!isPlainBranchName(name)) return null;
  const ref = `refs/heads/${name}`;
  const header = await runGit(cwd, [
    "for-each-ref",
    "--format=%(objectname)%09%(upstream:short)%09%(upstream:track)",
    ref,
  ]);
  const line = header?.split("\n")[0];
  if (!line) return null;
  const [sha, upstream, track] = line.split("\t");
  if (!sha) return null;

  const detail: GitBranchDetail = {
    name,
    sha,
    base: null,
    uniqueCommits: [],
    uniqueTruncated: false,
    lastCommit: null,
  };
  if (upstream) {
    detail.upstream = upstream;
    if (track) {
      const parsed = parseUpstreamTrack(track);
      if (parsed.upstreamGone) detail.upstreamGone = true;
      if (!parsed.upstreamGone) {
        detail.upstreamAhead = parsed.ahead ?? 0;
        detail.upstreamBehind = parsed.behind ?? 0;
      }
    } else {
      detail.upstreamAhead = 0;
      detail.upstreamBehind = 0;
    }
  }

  const commitFormat = "--format=%H%x09%at%x09%an%x09%s";
  const last = await runGit(cwd, ["log", "-1", commitFormat, ref]);
  detail.lastCommit = last ? (parseBranchCommits(last)[0] ?? null) : null;

  const base = await resolveDefaultBaseRefNoFetch(cwd);
  if (base !== "HEAD") {
    detail.base = base;
    const counts = await countAheadBehind(cwd, base, ref);
    if (counts) {
      detail.baseAhead = counts.ahead;
      detail.baseBehind = counts.behind;
    }
    const unique = await runGit(cwd, [
      "log",
      `--max-count=${MAX_UNIQUE_COMMITS + 1}`,
      commitFormat,
      `${base}..${ref}`,
    ]);
    if (unique) {
      const commits = parseBranchCommits(unique);
      detail.uniqueTruncated = commits.length > MAX_UNIQUE_COMMITS;
      detail.uniqueCommits = commits.slice(0, MAX_UNIQUE_COMMITS);
    }
  }
  return detail;
}

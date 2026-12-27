// Which commits a force push of a task branch would delete that the worktree
// never contained (#4409), typically ones a person added to the pull request.
// `pushBranch` (git-push.ts) calls this after fetching the branch. Every answer
// that cannot be had leaves the commit counted as foreign.
import { runGitCommand } from "./git-run.js";
import { resolveDefaultBaseRefNoFetch } from "./git-refs.js";

const READ_TIMEOUT_MS = 30_000;
// Reflog shas per `rev-list`, well inside Windows' command-line limit.
const REFLOG_CHUNK = 200;
const MAX_NAMED = 10;

/** How every `ForeignCommits.detail` starts: task-unpushed-hold.ts clears the
 * recorded error by it once the divergence resolves. */
export const FOREIGN_PUSH_ERROR_PREFIX = "Not pushed: ";

export interface ForeignCommits {
  /** Full shas, newest first. Empty when the two branches could not be compared. */
  shas: string[];
  /** The fetched remote tip, when it could be read. */
  remoteSha?: string;
  /** One line for a person: what was not pushed and why. */
  detail: string;
}

export type RemoteComparison =
  { foreign: null; remoteSha: string } | { foreign: ForeignCommits; remoteSha?: string };

type Read = (args: string[]) => ReturnType<typeof runGitCommand>;

const words = (text: string): string[] => text.split(/\s+/).filter(Boolean);

/** A merge of the default branch whose tree is the automatic merge of its
 * parents, as GitHub's "Update branch" makes: nothing of its own to lose. */
async function isPlainDefaultMerge(read: Read, sha: string, defaultRef: string): Promise<boolean> {
  const listed = await read(["rev-list", "--parents", "-n", "1", sha]);
  if (!listed.ok) return false;
  const [, first, second, ...more] = words(listed.stdout);
  if (!first || !second || more.length > 0) return false;
  if (!(await read(["merge-base", "--is-ancestor", second, defaultRef])).ok) return false;
  // Exits non-zero on a conflict (and on a git older than 2.38).
  const merged = await read(["merge-tree", "--write-tree", first, second]);
  const tree = await read(["rev-parse", `${sha}^{tree}`]);
  return merged.ok && tree.ok && words(merged.stdout)[0] === tree.stdout.trim();
}

/** Drops the commits reachable from a tip the local branch once had. */
async function notInReflog(
  read: Read,
  localRef: string,
  remoteSha: string,
  candidates: string[],
): Promise<string[]> {
  const reflog = await read(["log", "-g", "--no-show-signature", "--format=%H", localRef, "--"]);
  if (!reflog.ok) return candidates;
  const tips = [...new Set(words(reflog.stdout))];
  let left = candidates;
  for (let i = 0; i < tips.length && left.length > 0; i += REFLOG_CHUNK) {
    const unreached = await read([
      "rev-list",
      "--ignore-missing",
      remoteSha,
      "--not",
      ...tips.slice(i, i + REFLOG_CHUNK),
    ]);
    if (!unreached.ok) return left;
    const keep = new Set(words(unreached.stdout));
    left = left.filter((sha) => keep.has(sha));
  }
  return left;
}

export async function compareWithRemote(
  cwd: string,
  branch: string,
  headerValue: string,
  token: string,
  encodedCredential: string,
): Promise<RemoteComparison> {
  const git = (args: string[], header: string | null) =>
    runGitCommand(
      cwd,
      ["--no-replace-objects", ...args],
      header,
      token,
      encodedCredential,
      READ_TIMEOUT_MS,
    );
  const read: Read = (args) => git(args, null);
  const localRef = `refs/heads/${branch}`;
  const uncompared = (remoteSha?: string): RemoteComparison => ({
    remoteSha,
    foreign: {
      shas: [],
      remoteSha,
      detail: `${FOREIGN_PUSH_ERROR_PREFIX}could not compare ${branch} with origin/${branch}, so the push might delete commits the worktree never had. Fetch and rebase onto origin/${branch}, then push again.`,
    },
  });

  const remote = await read(["rev-parse", "--verify", `refs/remotes/origin/${branch}`]);
  if (!remote.ok) return uncompared();
  const remoteSha = remote.stdout.trim();
  const missing = await read(["rev-list", remoteSha, "--not", localRef]);
  if (!missing.ok) return uncompared(remoteSha);
  let left = words(missing.stdout);
  if (left.length === 0) return { foreign: null, remoteSha };

  const base = await resolveDefaultBaseRefNoFetch(cwd);
  const defaultRef = base.startsWith("origin/") ? `refs/remotes/${base}` : null;
  if (defaultRef) {
    // The default branch may be what moved the PR branch: freshen it first.
    await git(["fetch", "--quiet", "origin", base.slice("origin/".length)], headerValue);
    const offDefault = await read(["rev-list", remoteSha, "--not", localRef, defaultRef]);
    if (offDefault.ok) left = words(offDefault.stdout);
  }
  if (left.length > 0) left = await notInReflog(read, localRef, remoteSha, left);
  if (left.length > 0) {
    const cherry = await read(["cherry", localRef, remoteSha]);
    if (cherry.ok) {
      const equivalent = new Set(
        cherry.stdout
          .split("\n")
          .filter((line) => line.startsWith("- "))
          .map((line) => line.slice(2).trim()),
      );
      left = left.filter((sha) => !equivalent.has(sha));
    }
  }
  if (defaultRef) {
    const own: string[] = [];
    for (const sha of left) {
      if (!(await isPlainDefaultMerge(read, sha, defaultRef))) own.push(sha);
    }
    left = own;
  }
  if (left.length === 0) return { foreign: null, remoteSha };

  const named = await read([
    "log",
    "--no-walk=unsorted",
    "--no-show-signature",
    "--format=%h %s",
    ...left.slice(0, MAX_NAMED),
  ]);
  const names = named.ok
    ? named.stdout.trim().split("\n")
    : left.slice(0, MAX_NAMED).map((sha) => sha.slice(0, 7));
  const more = left.length > MAX_NAMED ? `, and ${left.length - MAX_NAMED} more` : "";
  return {
    remoteSha,
    foreign: {
      shas: left,
      remoteSha,
      detail: `${FOREIGN_PUSH_ERROR_PREFIX}origin/${branch} has ${left.length} commit${left.length === 1 ? "" : "s"} the worktree never had, which the push would delete: ${names.join("; ")}${more}. Fetch and rebase onto origin/${branch}, then push again.`,
    },
  };
}

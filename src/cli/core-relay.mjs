// core-relay.mjs — the relay machinery the review and triage commands share — the git-target inference and the relay send.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { execFileSync } from "node:child_process";
import { MullionSocketError } from "./client.mjs";
import { requestOwnSessionFallback } from "./core-common.mjs";

// How much of a review's or a triage's own text the CLI prints (issue #1704).
// The server already bounds it (MAX_REVIEW_BODY_CHARS in
// services/github-write.ts); this is the shorter excerpt a terminal can show
// without wrapping into a wall of text.
const MAX_CLI_REVIEW_BODY = 1_500;

/**
 * Clips a review or triage text to what a terminal can show. The cut is by
 * code point, so it cannot leave a lone surrogate behind (a plain slice
 * would split an emoji in half), and the ellipsis marks that it cut.
 */
function clipForTerminal(body) {
  if ([...body].length <= MAX_CLI_REVIEW_BODY) return body;
  return `${[...body].slice(0, MAX_CLI_REVIEW_BODY).join("")}…`;
}
// Where the agent actually is. The server resolves a relay request's repo from
// the session's PROJECT and its branch from the session's launch directory, so
// a session that also works in another repository (a sibling `.github` checkout)
// would ask about the wrong one. The CLI runs in the agent's shell, so ITS cwd
// is the repository being worked in: read the origin remote and the branch
// from it and send them along. `io.gitTarget` replaces the git calls in tests, `io.cwd` points them at a fixture.

// The host is anchored (start, `//` or `@` before it): an unanchored match read
// `https://mygithub.com/acme/widget.git` as acme/widget.
const GITHUB_REMOTE = /(?:^|\/\/|@)github\.com[:/]([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

// Every GIT_* variable is dropped, not just services/git-env.ts's list: this
// file is copied into dist/ verbatim and cannot import that TypeScript module,
// and a leaked GIT_DIR/GIT_CONFIG_* would point these two read-only calls at a
// repository other than the cwd's (test/git-env-guard.test.ts requires an
// explicit scrubbed env at every git spawn). Neither command's output is
// locale-dependent, so unlike gitEnv() there is no LC_ALL to pin.
function cliGitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return env;
}

// `-c gc.auto=0` — issue #1851. The source of truth is
// src/services/git-env.ts's GIT_NO_AUTO_GC; this file is copied into dist/
// verbatim and cannot import that TypeScript module (see cliGitEnv's comment
// above for the same constraint). test/cli/core.test.ts and
// test/git-env-guard.test.ts fail if the copies drift.
//
// git asks "while I'm here, should I tidy up this repo?" after some porcelain
// commands, and the background gc it can start can delete a loose object a
// CONCURRENT write is creating (#1836). This answers "no" for that one
// command, and writes nothing anywhere.
const GIT_NO_AUTO_GC = ["-c", "gc.auto=0"];

function git(args, cwd) {
  return execFileSync("git", [...GIT_NO_AUTO_GC, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
    env: cliGitEnv(),
  }).trim();
}

/** `{ repo, branch }` of the cwd's checkout; either is omitted when unknown. */
function inferGitTarget(io) {
  if (typeof io?.gitTarget === "function") return io.gitTarget();
  const out = {};
  try {
    // `io.cwd` is a test seam; production runs in the process's own cwd.
    const match = GITHUB_REMOTE.exec(git(["remote", "get-url", "origin"], io?.cwd));
    if (match) out.repo = match[1];
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], io?.cwd);
    // "HEAD" is a detached checkout: no branch to look a PR up by.
    if (branch && branch !== "HEAD") out.branch = branch;
  } catch {
    // Not a git checkout (or no origin): the server's own defaults apply.
  }
  return out;
}

/**
 * Sends a relay op, adding the target the cwd implies unless the caller named
 * one. An INFERRED repo that the server refuses (403: not a registered
 * project — a fork checkout, say) is retried without it, so inference can
 * only ever add a correct target, never turn a request that used to work into
 * a failure.
 */
async function sendRelayOp(client, op, body, opts, io, { infer }) {
  const send = (b) =>
    opts.session !== undefined
      ? client.request(op, b)
      : requestOwnSessionFallback(client, op, b, io, "'sessionId' is required", (ownId) => ({
          ...b,
          sessionId: ownId,
        }));
  if (!infer) return send(body);
  // An explicit --repo is the caller's whole answer: nothing is inferred then.
  const inferred = body.repo === undefined ? { ...inferGitTarget(io) } : {};
  // The inferred branch only stands in for a missing PR number and --branch: a
  // named PR makes it moot, and an explicit --branch must not be overridden.
  if (body.prNumber !== undefined || body.issueNumber !== undefined || body.branch !== undefined) {
    delete inferred.branch;
  }
  if (inferred.repo === undefined) return send(body);
  try {
    return await send({ ...body, ...inferred });
  } catch (err) {
    if (!(err instanceof MullionSocketError) || err.status !== 403) throw err;
    return send(body);
  }
}

export { MAX_CLI_REVIEW_BODY };
export { clipForTerminal };
export { sendRelayOp };

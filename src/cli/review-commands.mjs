// `mullion review` output and `mullion review wait` (the `reviews.wait` op;
// MCP `wait_for_review`, a server-side wait until a requested review lands).
// Split out of core.mjs, which hands it the helpers it shares with the other
// commands.
import { hasNoReviewRun, reviewStatusLines } from "./review-protocol.mjs";

/** `mullion review status`'s text. */
export function formatReviewStatus(r, clipForTerminal) {
  const lines = reviewStatusLines(r);
  if (hasNoReviewRun(r)) return lines[0];
  if (r.shuttingDown) lines.push("the review gateway is shutting down");
  if (r.error) lines.push(`error: ${r.error}`);
  if (r.output) lines.push(`reply: ${r.output}`);
  if (r.marker && r.marker.written === false) {
    lines.push(`marker: not written — ${r.marker.message}`);
  }
  if (r.github?.checked) {
    lines.push(
      r.github.review
        ? // No commit SHA: GitHub re-points an approval's commit_id at the PR's
          // current head when the branch is rewritten (s3ntin3l8/.github#129),
          // so it may name a commit the review never covered.
          `posted: ${r.github.review.author} ${r.github.review.state}`
        : "posted: nothing from a review bot yet",
    );
    // Issue #1704 — the reviewer's actual words, so an agent that asked for a
    // review does not have to go and fetch the PR to read them. The body is
    // already bounded server-side; the CLI only cuts it to a readable length.
    const body = r.github.review?.body;
    if (body) {
      const trimmed = clipForTerminal(body);
      lines.push(`review text: ${trimmed}`);
      if (r.github.review.bodyTruncated) lines.push("(the review text was cut short)");
    }
    if (r.github.review?.htmlUrl) lines.push(`review: ${r.github.review.htmlUrl}`);
  }
  return lines.join("\n");
}

export function createReviewWaitCommand({
  extractFlags,
  CliUsageError,
  parseWaitFlags,
  sendRelayOp,
  clipForTerminal,
  waitDefaultTimeoutMs,
  waitSocketSlackMs,
}) {
  /**
   * `mullion review wait [<runId>] [--pr <n>] [--repo <o/n>] [--branch <b>]
   * [--timeout <s>]` — a server-side wait until the review lands (or fails, or
   * a newer run replaces it). --timeout is in SECONDS (default 600, max 3600);
   * the socket request timeout is stretched past it.
   */
  return async function runReviewWait(client, args, opts, io) {
    const { flags, rest: positionals } = extractFlags(args, {
      pr: "string",
      repo: "string",
      branch: "string",
      timeout: "string",
    });
    if (positionals.length > 1) {
      throw new CliUsageError("usage: mullion review wait [<runId>] [--pr <n>] [--timeout <s>]");
    }
    const body = {};
    const runId = positionals[0];
    if (runId !== undefined) {
      if (flags.pr !== undefined || flags.repo !== undefined || flags.branch !== undefined) {
        throw new CliUsageError("a runId names the review: --pr/--repo/--branch do not apply");
      }
      body.runId = runId;
    } else {
      if (flags.repo !== undefined) body.repo = flags.repo;
      if (flags.branch !== undefined) body.branch = flags.branch;
      if (flags.pr !== undefined) {
        const prNumber = Number(flags.pr);
        if (!Number.isInteger(prNumber) || prNumber < 1) {
          throw new CliUsageError("--pr must be a positive integer");
        }
        body.prNumber = prNumber;
      }
    }
    Object.assign(body, parseWaitFlags({ timeout: flags.timeout }));
    if (opts.session !== undefined) body.sessionId = opts.session;
    client.requestTimeoutMs = (body.timeoutMs ?? waitDefaultTimeoutMs) + waitSocketSlackMs;
    // A named run needs no git target; without one, the PR is inferred from the
    // checkout the way `review status` does it.
    const result = await sendRelayOp(client, "reviews.wait", body, opts, io, {
      infer: runId === undefined,
    });
    return { json: result, text: formatReviewWait(result, clipForTerminal) };
  };
}

function formatReviewWait(r, clipForTerminal) {
  const run = r.runId ? `review run ${r.runId}` : "review";
  switch (r.state) {
    case "landed": {
      const lines = [`${run} landed: ${r.author ?? "the review bot"} ${r.verdict ?? "reviewed"}`];
      if (r.body) {
        lines.push(`review text: ${clipForTerminal(r.body)}`);
        if (r.bodyTruncated) lines.push("(the review text was cut short)");
      }
      if (r.htmlUrl) lines.push(`review: ${r.htmlUrl}`);
      return lines.join("\n");
    }
    case "failed":
      return `${run} ended without a review: ${r.runStatus} — tell the human; do not @mention the review bot`;
    case "superseded":
      return `${run} was replaced by a newer run, ${r.supersededBy} — wait on that one`;
    case "not_found":
      return `${run}: not known to this Mullion (never requested here, or the server restarted) — see "mullion review status"`;
    case "untracked":
      return `${run} was started outside this Mullion (${r.runStatus ?? "unknown"}) — see "mullion review status"`;
    default:
      if (r.landedSignal !== "ok") {
        return `${run}: Mullion cannot see whether it landed (${r.landedSignal}, run ${r.runStatus ?? "unknown"}) — see "mullion review status"`;
      }
      // Hermes can report a run completed that posted nothing.
      return r.runStatus === "completed"
        ? `${run}: Hermes reports the run completed, but no review has landed yet — see "mullion review status"`
        : `${run}: not landed yet (${r.runStatus ?? "status not read yet"}) — wait again`;
  }
}

// core-review.mjs — the review command family.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { WAIT_DEFAULT_TIMEOUT_MS, WAIT_SOCKET_SLACK_MS } from "./client.mjs";
import { createReviewWaitCommand, formatReviewStatus } from "./review-commands.mjs";
import { REVIEW_PROTOCOL_NOTE, REVIEW_REQUEST_TIMEOUT_MS } from "./review-protocol.mjs";
import { CliUsageError } from "./core-common.mjs";
import { extractFlags, parseWaitFlags } from "./core-flags.mjs";
import { clipForTerminal, sendRelayOp } from "./core-relay.mjs";

// reviews.request does several sequential network calls server-side (GitHub
// PR lookup, prompt fetch, Hermes health + dispatch), which can crowd the
// client's 30s default. The constant (and the review protocol's wording) live
// in review-protocol.mjs, which the MCP client imports too — one source, so
// the two clients cannot drift into contradicting each other.
const runReviewWait = createReviewWaitCommand({
  extractFlags,
  CliUsageError,
  parseWaitFlags,
  sendRelayOp,
  clipForTerminal,
  waitDefaultTimeoutMs: WAIT_DEFAULT_TIMEOUT_MS,
  waitSocketSlackMs: WAIT_SOCKET_SLACK_MS,
});

async function runReview(client, args, opts, io) {
  // `mullion review` requests; `status` and `stop <runId>` troubleshoot / cancel;
  // `wait [<runId>]` blocks until the review lands.
  const sub = ["status", "stop", "wait"].includes(args[0]) ? args[0] : "request";
  if (sub === "wait") return runReviewWait(client, args.slice(1), opts, io);
  const rest = sub === "request" ? args : args.slice(1);
  const { flags, rest: positionals } = extractFlags(rest, {
    pr: "string",
    repo: "string",
    branch: "string",
    force: "boolean",
  });
  const body = {};
  if (flags.force === true) {
    if (sub !== "request") throw new CliUsageError("--force only applies to a review request");
    body.force = true;
  }
  if (sub !== "stop") {
    if (flags.repo !== undefined) body.repo = flags.repo;
    if (flags.branch !== undefined) body.branch = flags.branch;
  }
  if (flags.pr !== undefined) {
    const prNumber = Number(flags.pr);
    if (!Number.isInteger(prNumber) || prNumber < 1) {
      throw new CliUsageError("--pr must be a positive integer");
    }
    body.prNumber = prNumber;
  }
  if (sub === "stop") {
    if (positionals.length !== 1) throw new CliUsageError("usage: mullion review stop <runId>");
    // The run is named, not derived from a PR.
    delete body.prNumber;
    body.runId = positionals[0];
  }
  if (opts.session !== undefined) body.sessionId = opts.session;
  client.requestTimeoutMs = REVIEW_REQUEST_TIMEOUT_MS;
  const op = sub === "request" ? "reviews.request" : `reviews.${sub}`;
  const result = await sendRelayOp(client, op, body, opts, io, { infer: sub !== "stop" });
  if (sub === "stop") {
    return { json: result, text: `review run ${result.runId}: ${result.status}` };
  }
  if (sub === "status") {
    return { json: result, text: formatReviewStatus(result, clipForTerminal) };
  }
  if (result.replayed) {
    // A replay dispatched no new run — but the warning (a bot review for this
    // commit already landed) is still the answer the caller wanted, so it is
    // not thrown away with the rest of the result.
    const warning = (result.warning ? ` — warning: ${result.warning}` : "") + markerNote(result);
    return {
      json: result,
      text:
        `no new review started for ${result.repo}#${result.prNumber}: Hermes returned the earlier run ` +
        `${result.runId} (${result.runStatus}) — a review of this commit is already under way. ` +
        `Wait for it; see "mullion review status".${warning}`,
    };
  }
  // Issue #1705 — the request may carry a warning (a bot review already landed
  // on this commit). It is not an error, but the caller asked for a review and
  // deserves to know a second one is on its way.
  const warning = (result.warning ? ` — warning: ${result.warning}` : "") + markerNote(result);
  return {
    json: result,
    // The rule, in the place the caller reads it right after asking: asking
    // again in the meantime is what used to queue a second review behind the
    // first. The wording is the shared one (review-protocol.mjs), so the CLI
    // and the MCP tool description cannot drift apart.
    text:
      `review requested for ${result.repo}#${result.prNumber} (run ${result.runId}). ` +
      REVIEW_PROTOCOL_NOTE +
      warning,
  };
}

// Issue #1790 — the in-flight marker is how the repository's own review
// workflow sees this run. When it could not be written the review still runs,
// but the workflow may start a second one, so the caller is told why.
function markerNote(result) {
  return result.marker && result.marker.written === false
    ? ` — marker not written: ${result.marker.message}`
    : "";
}

export { runReview };

// core-triage.mjs — the triage command family — the issue half of the relay.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { REVIEW_REQUEST_TIMEOUT_MS } from "./review-protocol.mjs";
import { CliUsageError } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";
import { clipForTerminal, sendRelayOp } from "./core-relay.mjs";

/**
 * `mullion triage` — the issue-triage half of the relay (issue #1629).
 *
 * Mirrors `mullion review`: a bare `mullion triage` requests a triage,
 * `mullion triage status` troubleshoots one, and `mullion triage stop <runId>`
 * cancels one (the stop is a relay run, so it uses the shared stop op).
 *
 * The issue number is always required: unlike a PR, there is no "current
 * issue" to infer from the session's branch.
 */
async function runTriage(client, args, opts, io) {
  const sub = args[0] === "status" || args[0] === "stop" ? args[0] : "request";
  const rest = sub === "request" ? args : args.slice(1);
  const { flags, rest: positionals } = extractFlags(rest, { issue: "string", repo: "string" });
  const body = {};
  if (sub !== "stop" && flags.repo !== undefined) body.repo = flags.repo;
  if (flags.issue !== undefined) {
    const issueNumber = Number(flags.issue);
    if (!Number.isInteger(issueNumber) || issueNumber < 1) {
      throw new CliUsageError("--issue must be a positive integer");
    }
    body.issueNumber = issueNumber;
  }
  if (sub === "stop") {
    if (positionals.length !== 1) throw new CliUsageError("usage: mullion triage stop <runId>");
    // The run is named, not derived from an issue.
    delete body.issueNumber;
    body.runId = positionals[0];
  } else if (body.issueNumber === undefined) {
    throw new CliUsageError(
      sub === "status"
        ? "usage: mullion triage status --issue <n>"
        : "usage: mullion triage --issue <n>",
    );
  }
  if (opts.session !== undefined) body.sessionId = opts.session;
  client.requestTimeoutMs = REVIEW_REQUEST_TIMEOUT_MS;
  const op =
    sub === "request" ? "triage.request" : sub === "status" ? "triage.status" : "reviews.stop";
  const result = await sendRelayOp(client, op, body, opts, io, { infer: sub !== "stop" });
  if (sub === "stop") {
    return { json: result, text: `triage run ${result.runId}: ${result.status}` };
  }
  if (sub === "status") {
    return { json: result, text: formatTriageStatus(result) };
  }
  // The route warns when the issue is closed (and the triage goes out
  // anyway) — the same way the review formatter renders its warning.
  const warning = result.warning ? ` — warning: ${result.warning}` : "";
  if (result.replayed) {
    return {
      json: result,
      text: `no new triage started for ${result.repo}#${result.issueNumber}: Hermes returned the earlier run ${result.runId} (${result.runStatus}) — see "mullion triage status"${warning}`,
    };
  }
  return {
    json: result,
    text: `triage requested for ${result.repo}#${result.issueNumber} (run ${result.runId}) — it will comment on the issue in a few minutes${warning}`,
  };
}

// The status payload carries the target's number as `number` (issue #1629);
// `prNumber` is the same number under its review-era name.
function triageNumber(r) {
  return r.number ?? r.prNumber;
}

function formatTriageStatus(r) {
  if (r.status === "not_found") {
    return `no triage run known for ${r.repo}#${triageNumber(r)} — none requested from this Mullion, or the server restarted`;
  }
  const lines = [`triage run ${r.runId} for ${r.repo}#${triageNumber(r)}: ${r.status}`];
  if (r.shuttingDown) lines.push("the triage gateway is shutting down");
  if (r.error) lines.push(`error: ${r.error}`);
  if (r.output) lines.push(`reply: ${r.output}`);
  if (r.github?.checked) {
    lines.push(
      r.github.comment
        ? `posted: ${r.github.comment.author} at ${r.github.comment.createdAt}`
        : "posted: nothing from a triage bot yet",
    );
    const body = r.github.comment?.body;
    if (body) {
      const trimmed = clipForTerminal(body);
      lines.push(`triage text: ${trimmed}`);
      if (r.github.comment.bodyTruncated) lines.push("(the triage text was cut short)");
    }
    // The attribution says how the comment was matched to the triage: the
    // marker Mullion's own prompt asks for, or merely the newest bot comment
    // after the dispatch (by the reviewer bot when one is configured; a custom
    // prompt may not use the marker) — which may not be the triage.
    if (r.github.comment?.attribution === "fallback") {
      lines.push("(newest bot comment, marker missing — may not be the triage)");
    }
    // Comments by other bots are skipped; when that is why nothing shows up,
    // say whose they were, so a mistyped reviewer bot login is visible.
    if (r.github.ignoredAuthors?.length) {
      lines.push(
        `(ignored a comment by ${r.github.ignoredAuthors.join(", ")} — not the configured reviewer bot)`,
      );
    }
    if (r.github.comment?.htmlUrl) lines.push(`comment: ${r.github.comment.htmlUrl}`);
  }
  return lines.join("\n");
}

export { runTriage };

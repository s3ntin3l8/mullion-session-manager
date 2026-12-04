// The review protocol's one source of truth for the CLIENT side.
//
// The policy about asking for a review lives here, and both clients (the CLI
// `mullion review` and the MCP `request_review` / `review_status` tools)
// import it, so the two surfaces cannot drift into contradicting each other.
// The server-side half (the relay itself, the guard that refuses a second
// review while one is in flight) is in src/services/hermes-review.ts.
//
// This file is plain ESM on purpose: src/mcp and src/cli are copied into
// dist/ verbatim by the build (see package.json's "build" script), so they
// cannot import a compiled TypeScript module.

/**
 * `reviews.request` resolves the PR, reads the head commit, fetches the
 * prompt, checks Hermes' health and dispatches — several sequential network
 * calls server-side, so it outlasts the control socket's 30s default.
 */
export const REVIEW_REQUEST_TIMEOUT_MS = 60_000;

// #2102 — `mullion task push` / `push_task_branch` wait on a real git push, so
// the client budget must outlast the slowest server-side path or the agent gets
// a bare timeout (no reason/guidance) while the push carries on: a local push is
// capped at 120s (GIT_TIMEOUT_MS) plus a best-effort 30s fetch before a
// force-with-lease; a remote-hosted push RPC is itself capped at 140s
// (remote-host-client.ts); and the request then runs a status check and a PR
// title sync. 240s leaves margin over all of that.
export const TASK_PUSH_REQUEST_TIMEOUT_MS = 240_000;

// #3592 — `set_setup_recipe` with `run: true` waits for the recipe to finish,
// which the runner caps at DEFAULT_SETUP_TIMEOUT_MS (15 min,
// setup-recipe-shared.ts). On a remote host the primary itself waits that plus
// a minute (remote-host-client-core.ts), and the op adds a PATCH, a worktree
// lookup and a log read around it: three minutes of margin, so the server's
// own "host unreachable" answer arrives before the client gives up.
export const SETUP_RECIPE_RUN_REQUEST_TIMEOUT_MS = 18 * 60 * 1000;

/**
 * What `review_status` adds about a review that is not the relay's own run, and
 * about a stuck one (#2634). Shared with the CLI's `review status`, which prints
 * the same advice, so the two cannot disagree about what an agent should do.
 */
export const REVIEW_STATUS_NOTE =
  "A review this Mullion did not dispatch (the repository's own workflow started it, or " +
  'the server restarted) is found through the PR\'s "Hermes review" check and comes back ' +
  'with source: "ledger". stuck: true means it will not finish on its own: with stuckReason ' +
  "dead_run or lost_run nothing is working on it any more; with overdue Hermes still calls it " +
  "running after an hour (stop_review stops it if you requested it). Either way tell the " +
  "human, and do NOT @mention the review bot — that queues another run behind the stuck one. " +
  "A dead run no longer counts as in flight, so request_review may be called again. not_found " +
  "with a runId means Hermes no longer knows that run (it expired or was lost); without one " +
  "there is no run known here and no review check on the PR's head; unknown means Hermes answered with something unreadable — retry later.";

/**
 * "No run known" only when there is no run: a ledger answer, or a relay run Hermes
 * has lost, keeps its run id and Hermes' own `not_found` status.
 */
export const hasNoReviewRun = (r) => r.status === "not_found" && !r.runId;

/**
 * The first lines of `mullion review status`: the run and its state, where it
 * came from, and — when it is stuck — what to do about it (#2634).
 * `not_found` is a single line.
 */
export function reviewStatusLines(r) {
  if (hasNoReviewRun(r)) {
    return [
      `no review run known for ${r.repo}#${r.prNumber} — none requested from this Mullion (or the server restarted), and no "Hermes review" check on the PR's head`,
    ];
  }
  const origin =
    r.source === "ledger"
      ? " (started outside this Mullion — found through the PR's review check)"
      : "";
  const gone = r.status === "not_found" ? " — Hermes no longer knows this run" : "";
  const lines = [`review run ${r.runId} for ${r.repo}#${r.prNumber}: ${r.status}${gone}${origin}`];
  // The one thing an agent must not do about a dead review is @mention the bot:
  // that queues another run behind it (the relay's own rule).
  if (r.stuck && r.stuckReason === "overdue") {
    // Hermes still calls it running, so "nothing is working on it" would be wrong.
    lines.push(
      `stuck (overdue) — Hermes still reports it ${r.status} after an hour, so it is likely wedged; stop it with "mullion review stop ${r.runId}" if you requested it, otherwise tell the human; do not @mention the review bot`,
    );
  } else if (r.stuck) {
    lines.push(
      `stuck (${r.stuckReason}) — nothing is working on this review; tell the human, and do not @mention the review bot`,
    );
  }
  return lines;
}

/**
 * The normative sentence about asking for a review. It is read by an agent
 * at the moment it is about to ask, which is the only moment the rule can
 * still change what it does.
 *
 * The rule exists because the alternative was measured: an agent that asked
 * again because the first request "took too long" got a SECOND review queued
 * behind the first, and every extra round made the next one slower (each
 * round inherits the previous rounds' transcript) until the queue tripped
 * Hermes' concurrent-run cap.
 */
export const REVIEW_PROTOCOL_NOTE =
  "One review per pull request at a time: a review that is already running " +
  "is not re-requested — the request is refused with its run id, and that " +
  "refusal is the answer, not an error to retry: wait for it, or stop it with " +
  "stop_review. A review takes 10-30 minutes; check review_status once " +
  "instead of asking again. After pushing fixes for a changes-requested " +
  "review, ask again only when no review is in flight. " +
  "Once the review bot has approved, apply its remaining suggestions and " +
  "push without requesting another review, even though the head moved: " +
  "small targeted fixes do not change the verdict, and re-reviewing them " +
  "only breeds more nits. Never re-trigger a review with an @mention of " +
  "the review bot: that path is for humans, and it queues another round " +
  "behind the running one.";

/**
 * What `force` is for. The relay refuses a request on a pull request the
 * review bot already approved (reviewRelay.reReviewAfterApproval), and this is
 * the way past that refusal — for the two cases that do need another look.
 */
export const REVIEW_FORCE_NOTE =
  "Ask for a review even though the review bot already approved this pull " +
  "request (otherwise refused with a 409). Only when your change grew " +
  "beyond the bot's suggestions, or a human asked for another review — " +
  "never to re-check small fixes.";

/**
 * What `repo` is for. The relay targets the repository of the session's
 * project by default; a session that also edits another repository (a sibling
 * `.github` repo, say) has to name it, or the request is about the wrong
 * repository's pull request. The server only honours a repository registered
 * as a Mullion project (403 otherwise).
 */
export const REVIEW_REPO_NOTE =
  "By default this targets the repository of the session's Mullion project. " +
  "When the pull request is in a DIFFERENT repository (you are also changing " +
  "a sibling repo), pass repo as owner/name — it must be registered as a " +
  "Mullion project — together with pr_number, or the branch you are on there; " +
  "without repo, a pr_number is looked up in the session's own repository.";

/**
 * How long `wait_for_review` waits by default where the client backgrounds a
 * long call (Claude Code): a review takes 10-30 minutes, so one call covers
 * the usual run. Other clients block on a call, so they keep the short wait
 * default (tools-wait.mjs).
 */
export const REVIEW_WAIT_LONG_DEFAULT_SECONDS = 1500;

/**
 * What `wait_for_review` (and `mullion review wait`) answers, and what to do
 * with each answer. It only watches: it never asks for another review, so it
 * cannot queue one behind the running review.
 */
export const REVIEW_WAIT_NOTE =
  "Blocks (server-side) until the requested review lands on the pull request and returns " +
  "its verdict, author, text and link (state: landed). It also ends when the run failed " +
  "(failed, with Hermes' runStatus), when a newer review run replaced it (superseded), when " +
  "no run is known (not_found). A review the repository's own workflow started (the run id a " +
  "refused request_review names, or the PR's latest review) is waited on the same way; one " +
  "that already finished with no review Mullion can see answers at once (untracked, with its " +
  "state: call review_status once). On timedOut:true " +
  "with landedSignal ok, call it again; with landedSignal unconfirmed or unavailable, or " +
  "runStatus completed and nothing landed, Mullion cannot see the review land — call " +
  "review_status once instead. It never requests a review, so waiting is always safe.";

/**
 * What `request_review` adds on a client that backgrounds a long tool call
 * (Claude Code): the next step is one wait, not a status check ten minutes on.
 */
export const REVIEW_WAIT_NEXT_NOTE =
  "On this client, call wait_for_review with the runId next: one long call that moves to " +
  "the background after two minutes, and you are told when the review lands — keep working " +
  "meanwhile instead of checking review_status.";

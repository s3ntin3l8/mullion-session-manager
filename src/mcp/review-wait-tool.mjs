// wait_for_review (the `reviews.wait` op): a server-side wait until a
// requested review lands on its pull request. A factory, like dock-tools.mjs,
// so it shares the wait helpers (tools-wait.mjs) its caller passes in.
import {
  REVIEW_PROTOCOL_NOTE,
  REVIEW_REPO_NOTE,
  REVIEW_WAIT_LONG_DEFAULT_SECONDS,
  REVIEW_WAIT_NEXT_NOTE,
  REVIEW_WAIT_NOTE,
} from "../cli/review-protocol.mjs";

/** wait_for_review's wait: longer than the other waits where the client
 * backgrounds a long call, since a review takes 10-30 minutes. */
export const REVIEW_WAIT_DEFAULTS = { longSeconds: REVIEW_WAIT_LONG_DEFAULT_SECONDS };

function description(host, waitDefaultNote) {
  return (
    "Wait for a review requested with request_review to land on the pull request. " +
    REVIEW_WAIT_NOTE +
    " Pass run_id (request_review's runId, or the one a refused request named), or omit it to wait on the latest review of the " +
    "session's PR (pr_number / repo / branch as for review_status). " +
    waitDefaultNote(host, REVIEW_WAIT_DEFAULTS)
  );
}

function validateRunId(args) {
  if (args?.run_id !== undefined && (typeof args.run_id !== "string" || args.run_id === "")) {
    throw new Error("run_id must be a non-empty string");
  }
}

export function createWaitForReviewTool({ normalizeWaitArgs, waitDefaultNote, waitTimeoutProp }) {
  function waitForReviewDescription(host) {
    return description(host, waitDefaultNote);
  }
  return {
    name: "wait_for_review",
    description: waitForReviewDescription(undefined),
    descriptionFor: waitForReviewDescription,
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The runId returned by request_review." },
        pr_number: {
          type: "integer",
          minimum: 1,
          description:
            "The PR number (with run_id: where to find a run the repository's own workflow started). Defaults to the open PR for the current branch.",
        },
        repo: {
          type: "string",
          pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$",
          description:
            "owner/name of the repository the PR is in, when it is not the session's project's repository.",
        },
        branch: {
          type: "string",
          description:
            "With repo and no pr_number: the branch in that repository to find the open PR for.",
        },
        timeoutSeconds: waitTimeoutProp,
      },
    },
    // Answered as an MCP task where the client declares the extension
    // (tasks.mjs): the task's whole timeout, without the per-call cap.
    task: {
      timeoutMs: (args, ctx) => {
        validateRunId(args);
        return normalizeWaitArgs(args, { ...ctx, task: true }, process.env, REVIEW_WAIT_DEFAULTS)
          .timeoutMs;
      },
    },
    async handler(args, client, ctx) {
      validateRunId(args);
      const { timeoutMs } = normalizeWaitArgs(args, ctx, process.env, REVIEW_WAIT_DEFAULTS);
      const result = await client.waitForReview({
        runId: args?.run_id,
        prNumber: args?.pr_number,
        repo: args?.repo,
        branch: args?.branch,
        timeoutMs,
        signal: ctx?.signal,
      });
      return JSON.stringify(result);
    },
  };
}

// request_review's description, here with wait_for_review's because on a
// client that backgrounds a long call it points at wait_for_review next.
const REQUEST_REVIEW_DESCRIPTION =
  "Ask the Mullion server to request an automated Hermes review of this session's pull " +
  "request. Reachable from inside a normal agent session (session scope). The review is " +
  "dispatched asynchronously and posts to the PR as the review bot within a few minutes; " +
  "the result carries a runId. " +
  REVIEW_PROTOCOL_NOTE +
  " Omit pr_number to use the open PR for the branch of the session's launch directory " +
  "(an agent that works in another worktree, e.g. .wt/<branch>, must pass pr_number or " +
  "branch — the tool cannot see where the agent cd'ed to). " +
  REVIEW_REPO_NOTE +
  " Fails with a clear " +
  "message if the relay isn't configured in Mullion's Settings → GitHub & reviews or no PR " +
  "exists yet. A commit that has ALREADY been reviewed is refused (409): there is nothing " +
  "new to review, so push a new commit to ask for another round, or dismiss that review " +
  "first. A commit whose review is still queued or running is refused too (wait for it); " +
  "but when the last run on the commit failed, was cancelled or was interrupted without " +
  "posting a review, ask again — no empty commit is needed. A session working an ACTIVE Task Master task is refused (409) for that task's own " +
  "PR: Task Master runs the task's review. Use this for a re-review after pushing fixes to a " +
  "changes-requested review; a newly opened PR is reviewed automatically. A PR the review bot " +
  "already APPROVED is refused (409) too — apply its suggestions and push; see `force`. The result may carry a `marker` object: `written: false` means the in-flight " +
  "marker (a check run the repository's own review workflow reads) could not be written, with " +
  "the reason — the review still runs, but that workflow may not see it.";

/** request_review's `descriptionFor(host)`: on a client that backgrounds a
 * long call (Claude Code) the next step is one wait_for_review, elsewhere the
 * "review_status once" rule the protocol note states. */
export function createRequestReviewDescription(backgroundsLongCalls) {
  return (host) =>
    backgroundsLongCalls(host)
      ? `${REQUEST_REVIEW_DESCRIPTION} ${REVIEW_WAIT_NEXT_NOTE}`
      : REQUEST_REVIEW_DESCRIPTION;
}

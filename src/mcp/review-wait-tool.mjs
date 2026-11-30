// wait_for_review (the `reviews.wait` op): a server-side wait until a
// requested review lands on its pull request. A factory, like dock-tools.mjs,
// so it shares tools.mjs's wait helpers without importing tools.mjs back.
import { REVIEW_WAIT_LONG_DEFAULT_SECONDS, REVIEW_WAIT_NOTE } from "../cli/review-protocol.mjs";

/** wait_for_review's wait: longer than the other waits where the client
 * backgrounds a long call, since a review takes 10-30 minutes. */
export const REVIEW_WAIT_DEFAULTS = { longSeconds: REVIEW_WAIT_LONG_DEFAULT_SECONDS };

function description(host, waitDefaultNote) {
  return (
    "Wait for a review requested with request_review to land on the pull request. " +
    REVIEW_WAIT_NOTE +
    " Pass run_id (request_review's runId), or omit it to wait on the latest review of the " +
    "session's PR (pr_number / repo / branch as for review_status). " +
    waitDefaultNote(host, REVIEW_WAIT_DEFAULTS)
  );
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
            "Without run_id: the PR number. Defaults to the open PR for the current branch.",
        },
        repo: {
          type: "string",
          pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$",
          description:
            "Without run_id: owner/name of the repository the PR is in, when it is not the session's project's repository.",
        },
        branch: {
          type: "string",
          description:
            "Without run_id, with repo and no pr_number: the branch in that repository to find the open PR for.",
        },
        timeoutSeconds: waitTimeoutProp,
      },
    },
    async handler(args, client, ctx) {
      if (args?.run_id !== undefined && (typeof args.run_id !== "string" || args.run_id === "")) {
        throw new Error("run_id must be a non-empty string");
      }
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

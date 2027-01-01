// The MCP tools for a Task Master branch push and the review/triage relay:
// push_task_branch, request_review, review_status, wait_for_review, stop_review,
// request_triage and triage_status. Split out of tools.mjs (issue #3689); the
// registry (TOOLS) stays there.

import { REVIEW_FORCE_NOTE, REVIEW_STATUS_NOTE } from "../cli/review-protocol.mjs";
import { createRequestReviewDescription, createWaitForReviewTool } from "./review-wait-tool.mjs";
import {
  WAIT_TIMEOUT_PROP,
  backgroundsLongCalls,
  normalizeWaitArgs,
  waitDefaultNote,
} from "./tools-wait.mjs";

const pushTaskBranch = {
  name: "push_task_branch",
  description:
    "Push this Task Master task's branch through Mullion. Use it instead of `git push` when " +
    "your prompt tells you to push (a conflict round, a CI fix): Mullion pushes with its own bot " +
    "identity and holds a change to .github/workflows/ until the operator approves it, and a " +
    "plain `git push` from this session is refused. Only the task's worker session can call it, " +
    "and only once the task has a pull request; for a feature build the call opens the draft " +
    "one. Commit first (a dirty worktree is refused). " +
    "Returns the PR url on success. A failure carries the reason and what to do: if the remote " +
    "moved (stale lease / non-fast-forward), fetch, rebase again (a feature build merges instead), re-run the gate and " +
    "call it again; if it needs workflow approval or the credentials are refused, only the operator can " +
    "fix that, so end your turn instead of trying another way to push.",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    return JSON.stringify(await client.pushTaskBranch());
  },
};

const requestReviewDescription = createRequestReviewDescription(backgroundsLongCalls);

const requestReview = {
  name: "request_review",
  description: requestReviewDescription(undefined),
  descriptionFor: requestReviewDescription,
  inputSchema: {
    type: "object",
    properties: {
      pr_number: {
        type: "integer",
        minimum: 1,
        description: "PR number to review. Defaults to the open PR for the current branch.",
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
      force: {
        type: "boolean",
        description: REVIEW_FORCE_NOTE,
      },
    },
  },
  async handler(args, client) {
    const result = await client.requestReview(args?.pr_number, {
      repo: args?.repo,
      branch: args?.branch,
      force: args?.force,
    });
    return JSON.stringify(result);
  },
};

const reviewStatus = {
  name: "review_status",
  description:
    "Check a review requested with request_review: returns the run's Hermes status " +
    "(queued, running, stopping, completed, failed, cancelled, interrupted, unknown, not_found), the review " +
    "bot's reply or error, and whether the bot's review actually landed on the PR — including the " +
    "review's own text and a link to it. Call it ONCE, about ten minutes after requesting: a " +
    "review takes 10-30 minutes, and this is not a poll loop — a second request_review while " +
    "one is in flight is refused, and asking again anyway is what used to queue a second " +
    "review behind the first. " +
    "Omit pr_number to use the open PR for the session's current branch; pass the same repo you requested with when the PR is not in the session's project's repository. " +
    REVIEW_STATUS_NOTE,
  inputSchema: {
    type: "object",
    properties: {
      pr_number: {
        type: "integer",
        minimum: 1,
        description: "PR number. Defaults to the open PR for the current branch.",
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
    },
  },
  async handler(args, client) {
    return JSON.stringify(
      await client.reviewStatus(args?.pr_number, { repo: args?.repo, branch: args?.branch }),
    );
  },
};

const stopReview = {
  name: "stop_review",
  description:
    "Stop a review run that this session started with request_review (pass its runId). " +
    "Runs started by other sessions are refused. Stopping is rarely needed — use it only for " +
    "a review that is stuck or was requested by mistake. Also stops a triage run this session " +
    "started with request_triage.",
  inputSchema: {
    type: "object",
    properties: {
      run_id: { type: "string", description: "The runId returned by request_review." },
    },
    required: ["run_id"],
  },
  async handler(args, client) {
    return JSON.stringify(await client.stopReview(args?.run_id));
  },
};

const requestTriage = {
  name: "request_triage",
  description:
    "Ask the Mullion server to relay an automated Hermes triage of an issue in this " +
    "session's repository. Reachable from inside a normal agent session (session scope). The " +
    "triage is dispatched asynchronously and posts its findings as a comment on the issue — " +
    "wait for it rather than requesting again (the result carries a runId; use triage_status " +
    "only to troubleshoot a triage that never shows up). One triage per issue at a time: a " +
    "request while one is running is refused with the run id of the triage that is already " +
    "working — that refusal is the answer, not an error to retry: wait for it, or stop it with " +
    "stop_review (it stops a triage run too). A repeat request for the same issue is also " +
    "refused for a cooldown period. " +
    "Fails with a clear message if the relay isn't configured in Mullion's Settings → " +
    "Integrations or the issue does not exist. The result may carry a warning when the issue " +
    "is closed — the request still goes through.",
  inputSchema: {
    type: "object",
    properties: {
      issue_number: {
        type: "integer",
        minimum: 1,
        description: "The issue number to triage, in this session's repository.",
      },
      repo: {
        type: "string",
        pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$",
        description:
          "owner/name of the repository the issue is in, when it is not the session's project's repository (it must be registered as a Mullion project).",
      },
    },
    required: ["issue_number"],
  },
  async handler(args, client) {
    return JSON.stringify(await client.requestTriage(args?.issue_number, { repo: args?.repo }));
  },
};

const triageStatus = {
  name: "triage_status",
  description:
    "Troubleshoot a triage requested with request_triage: returns the run's Hermes status " +
    "(queued, running, stopping, completed, failed, cancelled, interrupted, unknown, " +
    "not_found), the triage bot's reply or error, and whether its comment actually landed on " +
    "the issue — including the comment's text and a link to it. Use it when a requested triage " +
    "has not appeared after several minutes — not to poll in a loop. not_found means this " +
    "Mullion has no run for the issue (never requested here, or the server restarted).",
  inputSchema: {
    type: "object",
    properties: {
      issue_number: {
        type: "integer",
        minimum: 1,
        description: "The issue number the triage was requested for.",
      },
      repo: {
        type: "string",
        pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$",
        description:
          "owner/name of the repository the issue is in, when it is not the session's project's repository (it must be registered as a Mullion project).",
      },
    },
    required: ["issue_number"],
  },
  async handler(args, client) {
    return JSON.stringify(await client.triageStatus(args?.issue_number, { repo: args?.repo }));
  },
};

const waitForReview = createWaitForReviewTool({
  normalizeWaitArgs,
  waitDefaultNote,
  waitTimeoutProp: WAIT_TIMEOUT_PROP,
});

export {
  pushTaskBranch,
  requestReview,
  reviewStatus,
  waitForReview,
  stopReview,
  requestTriage,
  triageStatus,
};

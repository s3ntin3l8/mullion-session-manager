// The MCP tools a session uses on itself, over the hook socket: moving its work
// into a worktree, and reporting its own state. Split out of tools.mjs (issue
// #3689); the registry (TOOLS) stays there.

import { SELF_REPORT_STATES, statusTruncationNote } from "../cli/client.mjs";

/**
 * Issue #271, option 2 — lets the model itself decide "start work now" and
 * hand Mullion a seed/summary + an optional suggested base ref. Blocks
 * (via MullionClient.promoteRequest) until a human resolves it — see that
 * method's own doc comment for why this is deliberately not fire-and-forget:
 * the whole point of this action is deterministic isolation, not a nudge
 * the model could race past by continuing to edit the main checkout while
 * a human is still deciding.
 */
const promoteToWorktree = {
  name: "promote_to_worktree",
  description:
    "Move the current session's work into a new, isolated git worktree. Blocks until a " +
    "human approves or declines the request. On approval, this session ends and a new one " +
    "starts in the worktree, seeded with `summary` as its starting context — for opencode, " +
    "the full conversation history is also carried over when possible, alongside the seed.",
  inputSchema: {
    type: "object",
    required: ["summary"],
    properties: {
      summary: {
        type: "string",
        description: "A seed/summary of the work so far, for the new session's starting context.",
      },
      suggestedBaseRef: {
        type: "string",
        description:
          "A base ref to suggest for the new worktree's branch (e.g. the current branch).",
      },
    },
  },
  async handler(args, client) {
    const summary = typeof args?.summary === "string" ? args.summary : "";
    const suggestedBaseRef =
      typeof args?.suggestedBaseRef === "string" ? args.suggestedBaseRef : undefined;
    const result = await client.promoteRequest(summary, suggestedBaseRef);
    if (result.decision === "accepted") {
      return (
        `Approved — work moved to a new worktree` +
        (result.worktreePath ? ` at ${result.worktreePath}` : "") +
        (result.newSessionId !== null ? ` (session ${result.newSessionId})` : "") +
        `. This session is ending; continue in the new one.`
      );
    }
    return `Declined${result.reason ? `: ${result.reason}` : ""}. Continue on the current checkout.`;
  },
};

const reportStatus = {
  name: "report_status",
  description:
    "Report this session's own state to Mullion — for agents whose CLI has no Mullion hook " +
    "adapter, so a parent's wait_for_session and the dashboard can tell when you are working, " +
    "done, or need a human. `working` when you start a task (clears a previous `done`; it is a " +
    "one-shot signal, not a sticky state), `done` when you finish it, `needs_input` when you are " +
    "blocked on a person.",
  inputSchema: {
    type: "object",
    required: ["state"],
    properties: {
      state: { type: "string", enum: SELF_REPORT_STATES },
      message: {
        type: "string",
        description:
          "Short note (max 200 chars, longer is cut): what finished, or what you need. Ignored for `working`.",
      },
    },
  },
  async handler(args, client) {
    const state = typeof args?.state === "string" ? args.state : "";
    if (!SELF_REPORT_STATES.includes(state)) {
      throw new Error(`state must be one of ${SELF_REPORT_STATES.join(", ")}`);
    }
    await client.reportStatus(state, typeof args?.message === "string" ? args.message : undefined);
    // `working` ignores the message, so there is nothing to have truncated.
    return `status reported: ${state}${state === "working" ? "" : statusTruncationNote(args?.message)}`;
  },
};

export { promoteToWorktree, reportStatus };

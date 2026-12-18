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

const SHOW_HTML_MAX_BYTES = 512 * 1024;

const showHtml = {
  name: "show_html",
  description:
    "Show a chart, diagram or UI mockup to the human in a pane of the Mullion dashboard, " +
    "instead of describing it in text. STATIC HTML, CSS and inline SVG ONLY: the page is " +
    "rendered in a sandbox with no scripts, no forms and a locked-down content policy, so a " +
    "<script>, an event handler or a form does nothing, external images, fonts and " +
    "stylesheets do not load (inline everything; data: URIs are fine), and links are not " +
    "meant to be used. Max 512 KiB. Only the calling " +
    "session's own dashboard entry is written; the latest 10 items per session are kept. " +
    "Each call adds a new item and the dashboard shows a badge; it does not take focus.",
  inputSchema: {
    type: "object",
    required: ["title", "html"],
    properties: {
      title: { type: "string", description: "Short label shown on the pane tab (max 120 chars)." },
      html: {
        type: "string",
        description:
          "A complete static HTML document or fragment: HTML, CSS (a <style> element is fine) " +
          "and inline SVG. No scripts or external resources. Max 512 KiB.",
      },
    },
  },
  async handler(args, client) {
    const title = typeof args?.title === "string" ? args.title : "";
    const html = typeof args?.html === "string" ? args.html : "";
    if (title.trim() === "") throw new Error("title must be a non-empty string");
    if (html === "") throw new Error("html must be a non-empty string");
    if (Buffer.byteLength(html, "utf8") > SHOW_HTML_MAX_BYTES) {
      throw new Error("html is larger than 512 KiB");
    }
    const item = await client.showHtml(title, html);
    return `shown in the dashboard: "${item.title}" (item ${item.id})`;
  },
};

const watchPullRequest = {
  name: "watch_pull_request",
  description:
    "Ask Mullion to wake THIS session when its pull request needs you, so you need not poll: " +
    "CI failed, merge conflicts, a review was submitted, new comments, merged or closed. Applies " +
    "to the PR whose head branch this session has checked out. Each wake-up is one queued " +
    "message that names the PR number, repository, what changed (with counts) and its URL; it " +
    "never contains the PR's title, branch, check names, review or comment text, so run `gh` to " +
    "read the details. Changes that arrive while a message is still queued are folded into it. " +
    "The watch turns itself off on merge or close, and after 10 wake-ups (the last message says " +
    "so). Not available to Task Master task sessions. Only affects the calling session.",
  inputSchema: {
    type: "object",
    required: ["enabled"],
    properties: {
      enabled: { type: "boolean", description: "true to start watching, false to stop." },
    },
  },
  async handler(args, client) {
    if (typeof args?.enabled !== "boolean") throw new Error("enabled must be true or false");
    await client.watchPullRequest(args.enabled);
    return JSON.stringify({ watching: args.enabled });
  },
};

/** The tools a session uses on itself, in the order the server advertises them. */
const SELF_TOOLS = [promoteToWorktree, reportStatus, showHtml, watchPullRequest];

export { promoteToWorktree, reportStatus, showHtml, watchPullRequest, SELF_TOOLS };

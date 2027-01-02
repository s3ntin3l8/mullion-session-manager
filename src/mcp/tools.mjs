// Issue #271 — the `mullion mcp` tool registry (the extension point issue
// #134 builds on: adding a tool later is defining it in a tools-*.mjs module
// and appending it to TOOLS here, never touching server.mjs's dispatch loop).
// The tools themselves live in per-domain modules beside this one (issue
// #3689): tools-self.mjs, tools-sessions.mjs, tools-review.mjs,
// tools-projects.mjs and tools-devices.mjs, with the wait helpers they share in
// tools-wait.mjs; the older browser-, device-use, dock-, dock-config-,
// setup-recipe- and task-tools modules predate the split (file-tools.mjs
// follows their shape). TOOLS stays the one list the server advertises and
// dispatches on, and every entry in it comes from a static import, so a
// registered tool with no implementation fails at load rather than at call time.
//
// Each entry is
// `{ name, description, inputSchema, handler(args, client, ctx) }`, plus an
// optional `descriptionFor(host)` when the wording depends on the launching
// CLI (toolDescription; the wait tools). `ctx` is request-context.mjs's
// per-call context: the host, the client's initialize details, the call's
// abort signal (notifications/cancelled), progress and server->client
// requests; a handler that doesn't need it ignores it. `handler`
// returns a plain string (wrapped into MCP's `content: [{type:"text",...}]`
// shape by server.mjs), `{ content: [...] }` of ready-made MCP blocks (e.g. an
// image, issue #2884), or throws, which server.mjs turns into a tool-level
// `isError: true` result rather than a protocol-level failure.

import { createDockTools } from "./dock-tools.mjs";
import { getDockConfig, setDockConfig } from "./dock-config-tools.mjs";
import { getSetupRecipe, setSetupRecipe, waitForSetup } from "./setup-recipe-tools.mjs";
import { FILE_TOOLS } from "./file-tools.mjs";
import { SETTINGS_TOOLS } from "./tools-settings.mjs";
import { lintIssue } from "./issue-tools.mjs";
import { listTasks, getTask, retryTask, startTask, closeTask, archiveTask } from "./task-tools.mjs";
import { useDevice } from "./device-use.mjs";
import { useBrowser, browserAction } from "./browser-tools.mjs";
import { SELF_TOOLS } from "./tools-self.mjs";
import {
  listSessions,
  spawnChildSession,
  listSpawnTargets,
  listSpawnModels,
  listChildSessions,
  waitForSession,
  waitForOutput,
  promptSession,
  messageSession,
  getMessageStatus,
  CHILD_CONTROL_TOOLS,
  getScrollback,
  getSessionTranscript,
} from "./tools-sessions.mjs";
import {
  pushTaskBranch,
  requestReview,
  reviewStatus,
  waitForReview,
  stopReview,
  requestTriage,
  triageStatus,
} from "./tools-review.mjs";
import {
  finishFeatureTask,
  listFeatureParts,
  pushTaskPart,
  setFeatureParts,
  stopFeatureTask,
} from "./tools-feature.mjs";
import {
  listProjects,
  listActions,
  createPreview,
  deletePreview,
  listPreviews,
  getProjectTooling,
  setProjectTooling,
} from "./tools-projects.mjs";
import {
  listDevices,
  deviceAction,
  startDevice,
  stopDevice,
  deleteDevice,
} from "./tools-devices.mjs";
import {
  LONG_WAIT_DEFAULT_SECONDS,
  WAIT_DEFAULT_SECONDS,
  WAIT_TIMEOUT_PROP,
  backgroundsLongCalls,
  normalizeWaitArgs,
  waitDefaultNote,
} from "./tools-wait.mjs";

// The wait helpers moved to tools-wait.mjs (issue #3689); they stay part of
// this module's public surface.
export {
  LONG_WAIT_DEFAULT_SECONDS,
  WAIT_DEFAULT_SECONDS,
  backgroundsLongCalls,
  normalizeWaitArgs,
  waitDefaultNote,
};

// Returned as `instructions` from the server's initialize reply (server.mjs).
// MCP clients (Claude Code) fold it into the system prompt, so the model knows
// when to pick this server's browser over another browser integration. It lives
// here, beside the registry of the tools it must stay consistent with. Kept to a
// few sentences on purpose: it rides in context on every turn.
export const SERVER_INSTRUCTIONS =
  "Mullion's tools act on the Mullion session hosting you. For any browser task on this " +
  "project's own app (localhost, a dev server, a preview, verifying a UI change) use " +
  "`use_browser` rather than another browser integration: it launches on demand and the " +
  "human can watch it in the dashboard pane. Other browser tools (e.g. Claude in Chrome) are for " +
  "the human's own logged-in third-party sites. A `ref` is invalidated by the next " +
  "navigate/snapshot/find, so re-snapshot before reusing one.";

/**
 * The `instructions` for the initialize reply, or undefined when the host has
 * Mullion's browser turned off. The hook adapters write
 * MULLION_BROWSER_ENABLED=1 into this server's env only when
 * app.config.BROWSER_ENABLED is on (HookAdapterContext.browserEnabled); without
 * the gate a default install (feature off) would tell every agent to use a
 * browser that answers "Browser feature is disabled".
 */
export function serverInstructions(env = process.env) {
  return env.MULLION_BROWSER_ENABLED === "1" ? SERVER_INSTRUCTIONS : undefined;
}

// #134 part 2 — session/project/preview/dock management, over the control
// socket (MullionClient.controlRequest, client.mjs) rather than the hook
// socket use_browser/promote_to_worktree speak. See client.mjs's own header
// comment for the scope caveat (list_sessions, like list_tasks/get_task, is
// also session-reachable as a read-only, opt-in-respecting view):
// list_projects, create_preview, delete_preview and list_previews call
// full-scope-only control-socket ops, so they return a clear "not permitted
// for this connection's scope" error (not a crash) when this MCP server is
// the one auto-injected into a normal Claude Code session —
// MULLION_AUTH_TOKEN is deliberately never written into that per-session
// config (that would leak the operator's own credential onto disk for any
// agent to read). They work when `mullion mcp` is run directly with
// MULLION_AUTH_TOKEN set. start_dock_session / stop_dock_session are
// session-reachable for the caller's own project, its Docker log monitors
// included (another project's dock and stop by raw sessionId stay full scope).
// get_scrollback (defaults to the caller's own
// session), list_actions (defaults to the caller's own project) and
// request_review / review_status / wait_for_review / stop_review (always the caller's own
// session's PR and runs) are reachable at session scope too.

export { toolDescription } from "./tools-description.mjs";

const {
  startDockSession,
  listDockControls,
  getDockLogs,
  waitForDockOutput,
  switchDockBranch,
  stopDockSession,
} = createDockTools({ normalizeWaitArgs, waitDefaultNote, waitTimeoutProp: WAIT_TIMEOUT_PROP });

export const TOOLS = [
  ...SELF_TOOLS,
  useBrowser,
  browserAction,
  listDevices,
  useDevice,
  deviceAction,
  startDevice,
  stopDevice,
  deleteDevice,
  listSessions,
  startDockSession,
  listDockControls,
  getDockLogs,
  waitForDockOutput,
  switchDockBranch,
  spawnChildSession,
  listSpawnTargets,
  listSpawnModels,
  listChildSessions,
  waitForSession,
  waitForOutput,
  promptSession,
  messageSession,
  getMessageStatus,
  ...CHILD_CONTROL_TOOLS,
  stopDockSession,
  getDockConfig,
  setDockConfig,
  getSetupRecipe,
  setSetupRecipe,
  waitForSetup,
  ...FILE_TOOLS,
  getScrollback,
  getSessionTranscript,
  pushTaskBranch,
  stopFeatureTask,
  finishFeatureTask,
  listFeatureParts,
  setFeatureParts,
  pushTaskPart,
  listTasks,
  getTask,
  retryTask,
  startTask,
  closeTask,
  archiveTask,
  requestReview,
  reviewStatus,
  waitForReview,
  stopReview,
  requestTriage,
  triageStatus,
  listProjects,
  listActions,
  createPreview,
  deletePreview,
  listPreviews,
  getProjectTooling,
  setProjectTooling,
  lintIssue,
  ...SETTINGS_TOOLS,
];

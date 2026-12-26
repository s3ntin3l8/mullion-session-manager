// MCP tools for an agent session's own project's setup recipe (#3592), and
// waiting for its own setup run (#4359).
import { normalizeWaitArgs, waitDefaultNote, WAIT_TIMEOUT_PROP } from "./tools-wait.mjs";

const projectIdProp = {
  type: "string",
  description: "The project (full scope; defaults to your own project in a session).",
};

export const getSetupRecipe = {
  name: "get_setup_recipe",
  description:
    "Your project's setup recipe ({projectId, setupRecipe}): the shell command (`sh -c`; Git Bash on Windows) Mullion " +
    "runs to install dependencies in a fresh worktree or a new checkout on another host. null = none.",
  inputSchema: { type: "object", properties: { projectId: projectIdProp } },
  async handler(args, client) {
    return JSON.stringify(await client.getSetupRecipe(args?.projectId));
  },
};

export const setSetupRecipe = {
  name: "set_setup_recipe",
  description:
    "Set your project's setup recipe: the shell command (`sh -c`; Git Bash on Windows) Mullion runs in every fresh " +
    "worktree and new checkout (e.g. `npm ci`), so dev servers and branch previews there have their " +
    "dependencies. `recipe` is the command (trimmed; at most 4096 characters), null or '' clears it. " +
    "Validated like Settings → Edit project. With `run: true` the saved recipe also runs once in " +
    "your session's working directory on its host and the reply's `run` carries the outcome, exit " +
    "code and log tail (this replaces your session's setup log and status). It waits for the " +
    "recipe, up to 15 minutes; if your CLI cuts long tool calls short, run " +
    "`mullion project setup --set '<cmd>' --run` from the shell instead.",
  inputSchema: {
    type: "object",
    properties: {
      projectId: projectIdProp,
      recipe: { type: ["string", "null"], description: "The command; null clears it." },
      run: { type: "boolean", description: "Also run it once now, as a check." },
      sessionId: {
        type: "string",
        description: "Full scope only: the session whose directory `run` uses.",
      },
    },
    required: ["recipe"],
  },
  async handler(args, client) {
    const result = await client.setSetupRecipe(args?.projectId, {
      recipe: args?.recipe,
      run: args?.run,
      sessionId: args?.sessionId,
    });
    return JSON.stringify(result);
  },
};

function waitForSetupDescription(host) {
  return (
    "Wait for Mullion's setup recipe (the dependency install it runs in your fresh worktree) to " +
    "finish. Call it before the first command that needs dependencies, and do not start an " +
    "install while it runs. Returns {status, timedOut, logTail?}: `ok` (do not reinstall), " +
    "`failed` / `timeout` (the install did not finish; logTail has the end of its log), `none` " +
    "(no setup run for this session) or `running` with timedOut:true. " +
    waitDefaultNote(host)
  );
}

export const waitForSetup = {
  name: "wait_for_setup",
  description: waitForSetupDescription(undefined),
  descriptionFor: waitForSetupDescription,
  inputSchema: {
    type: "object",
    properties: {
      sessionId: {
        type: "string",
        description: "Full scope only: the session to wait for. Omit in a session.",
      },
      timeoutSeconds: WAIT_TIMEOUT_PROP,
    },
  },
  async handler(args, client, ctx) {
    const { timeoutMs } = normalizeWaitArgs(args, ctx);
    const result = await client.waitForSetup({
      sessionId: args?.sessionId,
      timeoutMs,
      signal: ctx?.signal,
    });
    return JSON.stringify(result);
  },
};

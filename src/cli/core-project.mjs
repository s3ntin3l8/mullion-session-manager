// core-project.mjs — the project command family.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import fs from "node:fs";
import { SETUP_RECIPE_RUN_REQUEST_TIMEOUT_MS } from "./review-protocol.mjs";
import { WAIT_DEFAULT_TIMEOUT_MS, WAIT_SOCKET_SLACK_MS } from "./client.mjs";
import { CliUsageError, readStdin, requestOwnSessionFallback, requireOne } from "./core-common.mjs";
import { extractFlags, parseWaitFlags } from "./core-flags.mjs";

const projectCommands = {
  async list(client) {
    const result = await client.request("projects.list", {});
    return { json: result };
  },
  // projectId is optional here (unlike project dock below): session scope
  // defaults to the connection's own pinned session's project when
  // omitted — see control-socket.ts's resolveTargetProjectId.
  async actions(client, args) {
    const body = args[0] !== undefined ? { projectId: args[0] } : {};
    const result = await client.request("projects.actions", body);
    return { json: result };
  },
  // Issue #2110 — the projects this session may pass to `session spawn-child
  // --project`. Only a coordinator project's sessions get an answer. The
  // session defaults to the current --session, then to MULLION_SESSION_ID
  // (same fallback as spawn-child).
  async targets(client, args, opts, io) {
    const parentId = args[0] ?? opts.session;
    if (parentId !== undefined) {
      const result = await client.request("projects.spawn_targets", {
        parentSessionId: parentId,
      });
      return { json: result };
    }
    const result = await requestOwnSessionFallback(
      client,
      "projects.spawn_targets",
      {},
      io,
      "'parentSessionId' is required",
      (ownId) => ({ parentSessionId: ownId }),
    );
    return { json: result };
  },
  async dock(client, args) {
    const projectId = requireOne(args, "project id");
    const result = await client.request("projects.dock", { projectId });
    return { json: result };
  },
  // #3592 — `setup [<projectId>]` reads the setup recipe; `--set <cmd>` sets
  // it, `--clear` removes it, and `--run` (with --set) also runs it once in
  // the session's directory (the global `--session` picks it at full scope).
  // No projectId = the session's own project. `--wait` (#4359) instead waits
  // for the session's own setup run (the global `--session` names it at full
  // scope) and exits 0 only for `ok` and `none`.
  async setup(client, args, opts = {}) {
    const usage =
      "usage: project setup [<projectId>] [--set <cmd> [--run] | --clear] | --wait [--timeout <s>]";
    const { flags, rest } = extractFlags(args, {
      set: "string",
      clear: "boolean",
      run: "boolean",
      wait: "boolean",
      timeout: "string",
    });
    if (rest.length > 1) throw new CliUsageError(usage);
    if (flags.timeout !== undefined && !flags.wait) {
      throw new CliUsageError("--timeout only applies together with --wait");
    }
    if (flags.wait) {
      if (flags.set !== undefined || flags.clear || flags.run || rest.length > 0) {
        throw new CliUsageError(usage);
      }
      const body = parseWaitFlags({ timeout: flags.timeout });
      if (opts.session !== undefined) body.sessionId = opts.session;
      const result = await client.request("projects.wait_setup", body, {
        timeoutMs: (body.timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS,
      });
      return { json: result, exitCode: ["ok", "none"].includes(result.status) ? 0 : 1 };
    }
    if (flags.set !== undefined && flags.clear) {
      throw new CliUsageError("--set and --clear are mutually exclusive");
    }
    if (flags.run && flags.set === undefined) throw new CliUsageError("--run needs --set <cmd>");
    const body = rest[0] !== undefined ? { projectId: rest[0] } : {};
    if (flags.set === undefined && !flags.clear) {
      return { json: await client.request("projects.get_setup_recipe", body) };
    }
    body.recipe = flags.clear ? null : flags.set;
    if (flags.run) {
      body.run = true;
      if (opts.session !== undefined) body.sessionId = opts.session;
      // The request waits for the recipe, which may take minutes.
      client.requestTimeoutMs = SETUP_RECIPE_RUN_REQUEST_TIMEOUT_MS;
    }
    return { json: await client.request("projects.set_setup_recipe", body) };
  },
  async tooling(client, args) {
    const { flags } = extractFlags(args, {
      project: "string",
      briefing: "string",
      skill: "string",
      reviewer: "string",
    });
    const projectId = flags.project ?? args[0];
    if (!projectId) {
      throw new CliUsageError(
        "project id is required: mullion project tooling <projectId> [flags]",
      );
    }
    // Read mode: no write flags provided
    if (!flags.briefing && !flags.skill && !flags.reviewer) {
      const result = await client.request("projects.get_tooling", { projectId });
      return { json: result };
    }
    // Write mode: read each file, send as strings.
    // Only one flag may use "-" (stdin); read it once and reuse.
    const stdinFlags = [flags.briefing, flags.skill, flags.reviewer].filter(
      (f) => f === "-",
    ).length;
    if (stdinFlags > 1) {
      throw new CliUsageError("only one flag may read from stdin (-)");
    }
    const stdinContent = stdinFlags === 1 ? await readStdin() : undefined;
    const readInput = (flag) => {
      if (flag === undefined) return undefined;
      if (flag === "-") return stdinContent;
      try {
        return fs.readFileSync(flag, "utf8");
      } catch (err) {
        if (err.code === "ENOENT") {
          throw new CliUsageError(`file not found: ${flag}`);
        }
        throw err;
      }
    };
    const body = { projectId };
    if (flags.briefing !== undefined) body.briefing = readInput(flags.briefing);
    if (flags.skill !== undefined) body.skill = readInput(flags.skill);
    if (flags.reviewer !== undefined) body.reviewerAgent = readInput(flags.reviewer);
    const result = await client.request("projects.set_tooling", body);
    return { json: result };
  },
};

export { projectCommands };

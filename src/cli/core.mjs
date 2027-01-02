// Phase 4 (#134, PR6) — the `mullion` CLI's entry point: the global flag
// pass, the command table, and the dispatch that runs one parsed invocation.
//
// Issue #3688 — this file used to hold the CLI's arg parsing, its output
// formatting AND every command's runner, at 1,551 code lines. The per-command
// runners and the shared parsing/formatting now live in `core-*.mjs` beside
// this file; the code moved unchanged, so the CLI's user-facing contract —
// its flags, its output text, its exit codes — is exactly what it was. The
// public surface is re-exported below, so every existing import (and
// the test/cli/core*.test.ts suites) keeps working unchanged.

import { CliUsageError } from "./core-common.mjs";
import { REF_INVALIDATION_NOTE, formatBrowserResult, formatRefTable } from "./browser-commands.mjs";
import { browserCommands } from "./core-browser.mjs";
import { bundleCommands } from "./core-bundle.mjs";
import { deviceCommands } from "./core-device.mjs";
import { dockCommands } from "./core-dock.mjs";
import { eventsCommands, runHistory } from "./core-events.mjs";
import { fileCommands } from "./core-file.mjs";
import { issueCommands } from "./core-issue.mjs";
import { parseGlobalFlags } from "./core-flags.mjs";
import { formatError } from "./core-format.mjs";
import { runNotify } from "./core-notify.mjs";
import { previewCommands } from "./core-preview.mjs";
import { projectCommands } from "./core-project.mjs";
import { runConfig } from "./core-config.mjs";
import { runReview } from "./core-review.mjs";
import { runStatus } from "./core-status.mjs";
import { runTriage } from "./core-triage.mjs";
import { runModels } from "./core-models.mjs";
import { runShowHtml } from "./core-show-html.mjs";
import { hostsCommands, settingsCommands } from "./core-settings.mjs";
import { sessionCommands } from "./core-session.mjs";
import { taskCommands } from "./core-task.mjs";
import { writeScreenshot } from "./screenshot-output.mjs";

// The public surface, re-exported so every existing import keeps working:
// the test/cli/core*.test.ts suites import all of these from here, and so do
// test/cli/device-pair-commands.test.ts, test/cli/review-wait.test.ts and
// test/cli/device-pair-qr.test.ts (runCommand) — none of which may change.
//
// GLOBAL_FLAG_SPEC moved to core-flags.mjs with the rest of the flag
// parsing, but it was exported from here before the split and stays
// exported from here: the split moves where a name lives, never which
// names this module publishes.
export { CliUsageError, formatError };
export { extractFlags, parseGlobalFlags, GLOBAL_FLAG_SPEC } from "./core-flags.mjs";
export { BROWSER_ACTIONS, parseBrowserArgs } from "./core-browser.mjs";
export { runSessionExec } from "./core-session-exec.mjs";
export { runEventsTail } from "./core-events.mjs";
export { sendHookNotification } from "./core-notify.mjs";

// ---------------------------------------------------------------------------
// Command resolution
// ---------------------------------------------------------------------------

const TOP_LEVEL_ALIASES = {
  ps: ["session", "list"],
  kill: ["session", "kill"],
  logs: ["session", "logs"],
  exec: ["session", "exec"],
};

// "history" is a STANDALONE command (verb: null, args = every remaining
// token), not a NOUNS entry: resolveCommand() below requires a NOUNS noun's
// very next token to be a verb, so `mullion history --kind foo` would
// resolve verb="--kind" -> "unknown command" if it were a NOUNS entry
// instead — `history` has no noun/verb split at all, just flags, the same
// shape `notify`/`config` already have.
const STANDALONE_COMMANDS = new Set([
  "notify",
  "status",
  "mcp",
  "config",
  "history",
  "review",
  "triage",
  "models",
  "show-html",
]);
const NOUNS = new Set([
  "session",
  "browser",
  "project",
  "preview",
  "dock",
  "events",
  "bundle",
  "device",
  "task",
  "file",
  "issue",
  "settings",
  "hosts",
]);

/** Resolves the leading tokens of a (post-global-flag-extraction) argv into
 * `{noun, verb, args}`, expanding the `ps`/`kill`/`logs`/`exec` top-level
 * aliases first. Returns `{error}` instead when the command path itself is
 * invalid — an unknown noun, or a noun requiring a verb that wasn't given —
 * distinct from a downstream handler's own argument-validation errors. */
export function resolveCommand(rest) {
  const [first, ...tail] = rest;
  if (first === undefined) return { error: "no command given — see 'mullion --help'" };
  if (first === "helper") {
    return {
      error:
        "'mullion helper' has moved to the Mullion desktop app — " +
        "install it from https://github.com/s3ntin3l8/mullion-helper/releases/latest",
    };
  }
  if (Object.prototype.hasOwnProperty.call(TOP_LEVEL_ALIASES, first)) {
    const [noun, verb] = TOP_LEVEL_ALIASES[first];
    return { noun, verb, args: tail };
  }
  if (STANDALONE_COMMANDS.has(first)) return { noun: first, verb: null, args: tail };
  if (NOUNS.has(first)) {
    const [verb, ...args] = tail;
    if (verb === undefined) return { error: `'${first}' requires a subcommand` };
    return { noun: first, verb, args };
  }
  return { error: `unknown command: ${first}` };
}

// The resolver's noun sets, exposed so a test can prove the command table and
// the resolver still agree (the same "GitHub Advanced Security" test-exposure
// precedent as project-setup.ts's `__testing.resolveWithin`).
export const __testing = { NOUNS, STANDALONE_COMMANDS };
export { REF_INVALIDATION_NOTE, formatBrowserResult, formatRefTable };
export const COMMANDS = {
  session: sessionCommands,
  browser: browserCommands,
  project: projectCommands,
  preview: previewCommands,
  dock: dockCommands,
  bundle: bundleCommands,
  device: deviceCommands,
  events: eventsCommands,
  task: taskCommands,
  file: fileCommands,
  issue: issueCommands,
  settings: settingsCommands,
  hosts: hostsCommands,
  notify: runNotify,
  status: runStatus,
  review: runReview,
  triage: runTriage,
  config: runConfig,
  history: runHistory,
  models: runModels,
  "show-html": runShowHtml,
};

export const USAGE = `Usage: mullion <command> [args] [flags]

Commands:
  session list|get|children|wait|prompt|message|message-status|create|spawn-child|kill|interrupt|detach-child|restore|watch-pr|rename|logs|transcript|exec (--exit-status on wait / wait-output / prompt --wait)
  session wait <id> [--until a,b]
                               without --until, ignores the hook watchdog's "silence"
                               (needs_input on a quiet agent that has hooks)
  session logs <id> [--text]   terminal output only: for a full-screen agent CLI (Claude Code,
                               Codex) it keeps no history, so use "session transcript <id>"
                               to read what the agent did or said
  browser navigate|click|fill|type|press|select|check|uncheck|hover|
          scroll|wait|dialog|get|upload|eval|snapshot|screenshot|find|console|errors|
          download|unbind
  project list|actions|targets|dock|tooling
  project setup [<projectId>] [--set <cmd> [--run] | --clear]   the setup recipe new worktrees
                               run (--run also runs it once, here, and reports the result)
  project setup --wait [--timeout <s>]   wait for this session's setup run (exit 0 for ok/none)
  preview create|get|delete|list
  dock start|stop|list
  file read <path> | write <path> [--create] [--expected-mtime <ms>] (content on stdin) | ls [<path>]
                               files in your own project (--project <id> at full scope);
                               .env / .env.* are refused at session scope
  device list|get|create|pair|pair-and-connect|pair-qr|discovered|connect|start|stop|delete|screenshot|tap|swipe|text|key|button|logs|logcat|clipboard|openurl
  device pair|pair-and-connect|pair-qr|discovered take [--host <hostId>] (an agent host instead of the primary)
  task list [--status <s>] [--project <id>] [--archived]
  task get <id>
  task retry <id> [--agent <a>] [--review-agent <r>]
  task start <id> [--agent <a>] [--review-agent <r>]
  task close <id> [--reason <text>]
  task archive <id>
  task unarchive <id>
  task push        push your Task Master branch through Mullion (gated; never git push)
  task stop        feature build: wait for a person (--kind plan|preview|question --note <text>)
  task done        feature build: declare the feature finished
  task parts [set] feature build: list the parts, or store the plan (JSON array on stdin)
  task part-push --title <t>   feature build: push your part and open its pull request
  issue lint --title <t> --body-file <path> [--label <l>]...
                               check an issue against the Task Master authoring rules (exit 1
                               on an error) before "gh issue create"
  settings get [<key>] | set <key> <value>   value is JSON, else a plain string; secrets, trusted
                               logins and agent permissions are the user's
  hosts list [<hostId>] | install|update <hostId> <cli|mullion>
  hosts set <hostId> <key> <value>   browserEnabled, emulatorGpu or autoUpdate.<cli>
  bundle status|resync|remove
  events tail [--children]
  history [--session <id>] [--kind <k>] [--since <ms>] [--until <ms>]
          [--limit <n>] [--cursor <c>]
  notify --message <text> [--title <t>]
  status <working|done|needs_input> [--message <text>]   (--message is ignored for working)
  review [--pr <n>] [--force]
  review status [--pr <n>]
  review wait [<runId>] [--pr <n>] [--timeout <s>]
  review stop <runId>
  triage --issue <n>
  triage status --issue <n>
  triage stop <runId>
  mcp
  config
  models [--agent <claude|codex|opencode|agy|mcode|grok>]   primary host's spawn models
  show-html <file> --title <t>   show a static HTML/CSS/SVG file (max 512 KiB) in a dashboard pane

Aliases: ps -> session list, kill -> session kill, logs -> session logs, exec -> session exec

Global flags: --json --session <id> --socket <path> --quiet

See docs/cli.md for the full reference, including the browser subcommand's
--ref/--selector targeting and the ref-invalidation note.
`;

/**
 * Runs one parsed CLI invocation end to end: resolves the command, runs its
 * handler, prints the result. Returns a process exit code — never throws
 * (every error path is caught and turned into a stderr message + non-zero
 * code) so mullion.mjs's own `main()` is a one-line `process.exit(await
 * runCommand(...))`.
 */
export async function runCommand(argv, { client, io }) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    io.stdout.write(USAGE);
    return 0;
  }
  const { rest, ...globalOpts } = parseGlobalFlags(argv);
  const resolved = resolveCommand(rest);
  if (resolved.error) {
    io.stderr.write(`${resolved.error}\n`);
    return 2;
  }

  const target = resolved.verb ? COMMANDS[resolved.noun]?.[resolved.verb] : COMMANDS[resolved.noun];
  if (!target) {
    const label = resolved.verb ? `${resolved.noun} ${resolved.verb}` : resolved.noun;
    io.stderr.write(`unknown command: mullion ${label}\n`);
    return 2;
  }

  try {
    const outcome = await target(client, resolved.args, globalOpts, io);
    if (outcome?.streamed) return 0;
    if (outcome?.screenshot !== undefined) {
      writeScreenshot(outcome, globalOpts, io);
      return 0;
    }
    if (globalOpts.json) {
      if (!globalOpts.quiet) {
        io.stdout.write(`${JSON.stringify(outcome?.json ?? outcome, null, 2)}\n`);
      }
    } else {
      const text = outcome?.text ?? JSON.stringify(outcome?.json ?? outcome, null, 2);
      if (!globalOpts.quiet) io.stdout.write(`${text}\n`);
    }
    return typeof outcome?.exitCode === "number" ? outcome.exitCode : 0;
  } catch (err) {
    if (err instanceof CliUsageError) {
      io.stderr.write(`${err.message}\n`);
      return 2;
    }
    io.stderr.write(`${formatError(err, client)}\n`);
    return 1;
  } finally {
    client.close?.();
  }
}

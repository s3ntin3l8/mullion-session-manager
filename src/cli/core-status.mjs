// core-status.mjs — the status command — self-reported state for CLIs without a hook adapter.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import {
  SELF_REPORT_STATES,
  sendHookMessage,
  statusHookMessages,
  statusTruncationNote,
} from "./client.mjs";
import { CliUsageError } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";

// status — self-reported state for CLIs without a hook adapter (issue #1623).
// Same hook-socket channel as `notify`; see statusHookMessages in client.mjs.
async function runStatus(client, args, opts, io) {
  const { flags, rest } = extractFlags(args, { message: "string" });
  const state = rest[0];
  if (rest.length !== 1 || !SELF_REPORT_STATES.includes(state)) {
    throw new CliUsageError(`usage: status <${SELF_REPORT_STATES.join("|")}> [--message <text>]`);
  }
  await sendHookMessage({
    hookSocketPath: io.env.MULLION_HOOK_SOCKET,
    hookToken: io.env.MULLION_HOOK_TOKEN,
    message: statusHookMessages(state, flags.message),
    what: "mullion status",
  });
  const note = state === "working" ? "" : statusTruncationNote(flags.message);
  return { text: `status reported: ${state}${note}` };
}

export { runStatus };

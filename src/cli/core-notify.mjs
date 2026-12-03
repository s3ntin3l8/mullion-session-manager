// core-notify.mjs — the notify command — a hook-socket notification that bypasses the control socket.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { sendHookMessage } from "./client.mjs";
import { CliUsageError } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";

// ---------------------------------------------------------------------------
// notify — bypasses the control socket entirely, writes directly to the hook
// socket (MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN), the channel
// src/hooks/forwarder.mjs already speaks. Deliberate deviation from #190:
// no --session support, since hook-socket auth pins the connection to
// whichever session's token is presented — there is no "notify a different
// session" over this channel.
// ---------------------------------------------------------------------------

export function sendHookNotification({ hookSocketPath, hookToken, title, body }) {
  return sendHookMessage({
    hookSocketPath,
    hookToken,
    message: { kind: "notification", title, body },
    what: "mullion notify",
  });
}
async function runNotify(client, args, opts, io) {
  const { flags } = extractFlags(args, { message: "string", title: "string" });
  if (flags.message === undefined) throw new CliUsageError("--message is required");
  await sendHookNotification({
    hookSocketPath: io.env.MULLION_HOOK_SOCKET,
    hookToken: io.env.MULLION_HOOK_TOKEN,
    title: flags.title ?? "mullion",
    body: flags.message,
  });
  return { text: "notification sent" };
}

export { runNotify };

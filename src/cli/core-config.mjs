// core-config.mjs — the config command — what the CLI's own connection can see.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { MullionSocketError } from "./client.mjs";

async function runConfig(client, _args, _opts, io) {
  const info = {
    socketPath: client.socketPath,
    tokenSource: client.tokenSource,
    // Injected into every session's env alongside MULLION_SOCKET_PATH
    // (pty-manager.ts's bootstrapMaster()) — surfaced here so `mullion
    // config` can confirm which session id, if any, this shell is
    // actually running inside.
    sessionId: io.env.MULLION_SESSION_ID,
  };
  try {
    await client.request("ping", {});
    info.reachable = true;
    try {
      await client.request("projects.list", {});
      info.scope = "full";
    } catch (err) {
      info.scope = err instanceof MullionSocketError && err.status === 403 ? "session" : "unknown";
    }
  } catch (err) {
    info.reachable = false;
    info.error = err.message;
  }
  const text = [
    `socket:  ${info.socketPath}`,
    `token:   ${info.tokenSource ?? "(none)"}`,
    info.sessionId ? `session: ${info.sessionId}` : null,
    `reachable: ${info.reachable}`,
    info.scope ? `scope:   ${info.scope}` : info.error ? `error:   ${info.error}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  return { json: info, text };
}

export { runConfig };

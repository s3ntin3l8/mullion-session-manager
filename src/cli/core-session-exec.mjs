// core-session-exec.mjs — `session exec` — the raw-mode/SIGWINCH plumbing, injected as `io` so it stays unit-testable.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { CHECKOUT_WAIT_SOCKET_TIMEOUT_MS } from "./client.mjs";

// ---------------------------------------------------------------------------
// session exec — the raw-mode/SIGWINCH plumbing is injected as `io` so this
// stays unit-testable with fakes; mullion.mjs wires `io` to the real
// process.stdin/stdout/signals. See that file's header for why exec's OS
// wiring itself lives there instead.
// ---------------------------------------------------------------------------

export async function runSessionExec(client, { projectId, command, cols, rows, killOnExit }, io) {
  const session = await client.request(
    "sessions.create",
    { projectId, command },
    { timeoutMs: CHECKOUT_WAIT_SOCKET_TIMEOUT_MS },
  );
  const sessionId = session.id;
  const stream = await client.openStream("sessions.attach", { sessionId, cols, rows });
  // Surfaces a failed attach (unknown/killed session, a multi-host proxy
  // failure) as a normal thrown error instead of an unhandled rejection —
  // openStream()'s own defensive catch only prevents the process crash, it
  // doesn't make this function return sensibly on failure.
  await stream.opened;

  let exited = false;
  const onFrame = (msg) => {
    if (msg.type === "data" && typeof msg.b64 === "string") {
      io.stdout.write(Buffer.from(msg.b64, "base64"));
    } else if (msg.type === "exited") {
      exited = true;
    }
  };
  const onStdinData = (chunk) => {
    stream.send("sessions.input", { b64: Buffer.from(chunk).toString("base64") });
  };
  const onResize = () => {
    const size = io.getSize();
    stream.send("sessions.resize", { cols: size.cols, rows: size.rows });
  };

  stream.on("frame", onFrame);
  io.stdin.on("data", onStdinData);
  const removeResize = io.onResize(onResize);
  io.setRawMode?.(true);

  try {
    await new Promise((resolve) => {
      // "close" also fires for a stream that ends via a {type:"closed"}
      // frame (client.mjs's ControlStream), not just {type:"exited"} —
      // either way there is nothing left to forward stdin to.
      stream.on("close", resolve);
      io.onInterrupt(() => {
        if (!exited) stream.close("sessions.detach");
        resolve();
      });
    });
    // Only kill a session the local wrapper interrupted out of WHILE the
    // remote program was still running — one that already exited on its
    // own (exited === true) has nothing left to kill.
    if (killOnExit && !exited) {
      // The user explicitly opted into --kill-on-exit — a failed kill
      // (session already gone, connection dropped) shouldn't crash the
      // exec wrapper on its way out, but should be visible rather than
      // silently swallowed (Hermes review, PR #402).
      await client.request("sessions.kill", { sessionId }).catch((err) => {
        io.stderr.write(`warning: failed to kill session ${sessionId}: ${err.message}\n`);
      });
    }
  } finally {
    io.stdin.removeListener("data", onStdinData);
    removeResize();
    io.setRawMode?.(false);
  }
  return { sessionId, exited };
}

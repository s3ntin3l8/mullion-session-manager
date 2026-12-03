// core-events.mjs — the events family — the live tail, and the durable history query.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { extractFlags } from "./core-flags.mjs";

export async function runEventsTail(client, io, { includeChildren = false } = {}) {
  const stream = await client.openStream(
    "events.subscribe",
    includeChildren ? { includeChildren: true } : {},
  );
  await stream.opened;
  stream.on("frame", (msg) => {
    // Event frames carry NO "type" field at all — unlike every other
    // unsolicited frame on this socket ({"type":"data"|"exited"|"closed"}),
    // an event frame IS the NotificationEvent object itself with this
    // stream's own multiplexing `id` merged in: {id, seq, sessionId, kind,
    // ts, payload}. docs/socket-api.md is explicit that `kind` is not
    // renamed to `type` and a client must recognize an event frame by the
    // presence of `seq`/`kind` instead — `id` is stripped before printing
    // since it's this stream's plumbing, not part of the real event.
    if (typeof msg.kind === "string" && typeof msg.seq === "number") {
      const { id: _streamId, ...event } = msg;
      io.stdout.write(`${JSON.stringify(event)}\n`);
    }
  });
  await new Promise((resolve) => {
    stream.on("close", resolve);
    io.onInterrupt(() => {
      stream.close("events.unsubscribe");
      resolve();
    });
  });
}
const HISTORY_SPEC = {
  kind: "string",
  since: "number",
  until: "number",
  limit: "number",
  cursor: "number",
};
const eventsCommands = {
  async tail(client, args, _opts, io) {
    const { flags } = extractFlags(args, { children: "boolean" });
    await runEventsTail(client, io, { includeChildren: flags.children === true });
    return { streamed: true };
  },
};
// Issue #213 (roadmap 4.7) — queries persisted session-event history (the
// new `session_events` table, opt-in via Settings' event-persistence
// toggle) via the `events.query` control-socket op. Distinct from `events
// tail` above: that's a live push feed of the in-memory ring buffer; this is
// a one-shot query over durable storage, with filters. `mullion logs` (the
// `session logs` alias) is a wholly separate, unchanged command — raw
// base64 PTY scrollback bytes, not notification events at all.
async function runHistory(client, args, opts) {
  const { flags } = extractFlags(args, HISTORY_SPEC);
  const body = {};
  if (opts.session !== undefined) body.sessionId = opts.session;
  if (flags.kind !== undefined) body.kind = flags.kind;
  if (flags.since !== undefined) body.since = flags.since;
  if (flags.until !== undefined) body.until = flags.until;
  if (flags.limit !== undefined) body.limit = flags.limit;
  if (flags.cursor !== undefined) body.cursor = flags.cursor;
  const result = await client.request("events.query", body);
  return { json: result };
}

export { eventsCommands };
export { runHistory };

// core-format.mjs — output formatting — the error message a CLI user reads when the socket refuses.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { MullionSocketError } from "./client.mjs";

/** Enriches the server's flat "not permitted for this connection's scope"
 * 403 with what actually went wrong and how to fix it — the scope trap a
 * session-scoped connection (every session's own MULLION_HOOK_TOKEN) hits
 * on any full-scope-only op (sessions.create, projects.list/dock,
 * previews.*, agents.list). A bare "403 forbidden" here would send an agent
 * running inside a session down a debugging rabbit hole for something
 * that's actually just "this op needs an operator credential." */
export function formatError(err, client) {
  if (err instanceof MullionSocketError) {
    if (err.status === 403 && /scope/.test(err.message)) {
      const via = client?.tokenSource ?? "no token";
      if (
        via === "MULLION_HOOK_TOKEN" &&
        !/not permitted for this connection's scope/.test(err.message)
      ) {
        // A policy refusal of an op a session may run (wrong target), not an
        // operator-only op: say what was refused and nothing more.
        return `${err.message} (connected via ${via}).`;
      }
      if (via === "MULLION_HOOK_TOKEN") {
        // A session cannot hold MULLION_AUTH_TOKEN, so "set it" is not advice it can follow.
        return (
          `${err.message} (connected via ${via}). ` +
          "This operation is operator-only: a session never holds full scope. " +
          "If you are the operator and this shell is one Mullion started, run " +
          "`export MULLION_AUTH_TOKEN=<token>` (the CLI prefers it over the session token; " +
          "`mullion config` then shows the scope) or run the command from a terminal outside " +
          "Mullion. The token is the MULLION_AUTH_TOKEN in the install's .env (docs/auth.md); " +
          "an install that signs in with OIDC only has none, so add one there or use the web UI. " +
          "Of the reads that reach beyond your own session, only `session list`, " +
          "`task list` and `task get` work; they cover other projects only when this " +
          "project is a coordinator and the target project accepts it, and a project " +
          "that is out of reach looks like one that does not exist. Ops that act on " +
          "your own session (session get/children, your project's dock, device, " +
          "browser, project actions) are unaffected."
        );
      }
      return (
        `${err.message} (connected via ${via}). ` +
        "This command needs full scope — set MULLION_AUTH_TOKEN, or run it " +
        "from outside a session (session env only ever carries MULLION_HOOK_TOKEN)."
      );
    }
    if (/is not supported on \S+ devices$/.test(err.message)) return err.message;
    return `${err.message || "request failed"}${err.status ? ` (status ${err.status})` : ""}`;
  }
  return err.message || String(err);
}

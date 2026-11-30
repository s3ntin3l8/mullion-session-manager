import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A per-APP SESSIONS_DIR, for a test file that builds a SECOND app (the
// agent-role one) alongside its primary app.
//
// The reason it exists: `test/setup.ts` gives every test FILE its own
// SESSIONS_DIR, and both apps in a file would otherwise inherit it — so their
// `hooksPlugin` listeners would collide on the same `hooks.sock` path and the
// second build would fail with `SocketAlreadyListeningError`. This helper is
// the per-app one: a fresh directory per app, under the OS temp dir, made by
// mkdtempSync (atomic, owner-only) so a credential an agent test seeds there
// is not world-readable (CodeQL js/insecure-temporary-file).
//
// `prefix` is the caller-supplied name fragment, so each file keeps the
// directory name it has always used (e.g. "projects" ->
// `projects-agent-sessions-<pid>-<random>`).
export function uniqueSessionsDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-agent-sessions-${process.pid}-`));
}

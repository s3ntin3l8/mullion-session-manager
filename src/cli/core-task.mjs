// core-task.mjs — the task command family.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { TASK_PUSH_REQUEST_TIMEOUT_MS } from "./review-protocol.mjs";
import { createTaskCommands } from "./task-commands.mjs";
import { readAll, requireOne } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";

const taskCommands = createTaskCommands({
  extractFlags,
  requireOne,
  readAll,
  taskPushTimeoutMs: TASK_PUSH_REQUEST_TIMEOUT_MS,
});

export { taskCommands };

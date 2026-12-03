// core-dock.mjs — the dock command family.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { createDockCommands } from "./dock-commands.mjs";
import { CliUsageError, requireOne } from "./core-common.mjs";

const dockCommands = createDockCommands({ CliUsageError, requireOne });

export { dockCommands };

// core-file.mjs — the file command family (#1570).

import { createFileCommands } from "./file-commands.mjs";
import { readAll, requireOne } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";

const fileCommands = createFileCommands({ extractFlags, requireOne, readAll });

export { fileCommands };

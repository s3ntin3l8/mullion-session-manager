// The dispatch table and the runners have to stay in sync: a noun the resolver
// knows but the table has no entry for is a command with no runner, and a
// table for a noun the resolver cannot reach is dead code.
//
// These live in their own file rather than in core.test.ts, which is a
// recorded giant in the file-size ratchet — a file that may not grow.
import { describe, it, expect } from "vitest";
import * as core from "../../src/cli/core.mjs";
import { COMMANDS, __testing, resolveCommand } from "../../src/cli/core.mjs";

// The names core.mjs published before issue #3688 split it. The split moves
// where a name LIVES; it must not change which names this module publishes.
// GLOBAL_FLAG_SPEC is here because the split dropped it by accident — the
// flag parsing moved to core-flags.mjs and the re-export list was written
// from memory rather than from the old file's export list.
const PUBLIC_EXPORTS = [
  "BROWSER_ACTIONS",
  "COMMANDS",
  "CliUsageError",
  "GLOBAL_FLAG_SPEC",
  "REF_INVALIDATION_NOTE",
  "USAGE",
  "extractFlags",
  "formatBrowserResult",
  "formatError",
  "formatRefTable",
  "parseBrowserArgs",
  "parseGlobalFlags",
  "resolveCommand",
  "runCommand",
  "runEventsTail",
  "runSessionExec",
  "sendHookNotification",
];

describe("the command table and the resolver", () => {
  it("reaches every command the table has", () => {
    for (const [noun, table] of Object.entries(COMMANDS)) {
      if (typeof table === "function") {
        // A standalone command (`mullion notify`): the noun alone resolves it.
        const resolved = resolveCommand([noun]);
        expect(resolved.error).toBeUndefined();
        expect(resolved.noun).toBe(noun);
        continue;
      }
      for (const verb of Object.keys(table)) {
        const resolved = resolveCommand([noun, verb]);
        expect(resolved.error).toBeUndefined();
        expect(resolved.verb).toBe(verb);
      }
    }
  });

  it("has a runner for every noun the resolver knows", () => {
    // `mcp` is the one noun without a table here: `mullion mcp` execs the MCP
    // server itself (src/cli/mullion.mjs), so it never reaches COMMANDS.
    const known = [...__testing.NOUNS, ...__testing.STANDALONE_COMMANDS].filter(
      (noun) => noun !== "mcp",
    );
    for (const noun of known) {
      expect(Object.keys(COMMANDS), `no runner for "${noun}"`).toContain(noun);
    }
  });

  it("still publishes every name it published before the split", () => {
    // The exact set, so a name DROPPED is a failure and not just a name
    // added. `__testing` is the one addition: the seam that lets a test
    // prove the table and the resolver agree.
    expect(
      Object.keys(core)
        .filter((name) => name !== "__testing")
        .sort(),
    ).toEqual([...PUBLIC_EXPORTS].sort());
  });
});

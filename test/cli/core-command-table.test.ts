// The dispatch table and the runners have to stay in sync: a noun the resolver
// knows but the table has no entry for is a command with no runner, and a
// table for a noun the resolver cannot reach is dead code.
//
// These live in their own file rather than in core.test.ts, which is a
// recorded giant in the file-size ratchet — a file that may not grow.
import { describe, it, expect } from "vitest";
import { COMMANDS, __testing, resolveCommand } from "../../src/cli/core.mjs";

// The dispatch table and the runners have to stay in sync: a noun the resolver
// knows but the table has no entry for is a command with no runner, and a
// table for a noun the resolver cannot reach is dead code.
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
});

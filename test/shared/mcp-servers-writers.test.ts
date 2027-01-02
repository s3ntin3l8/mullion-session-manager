import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

// `mcpServers` is the one setting a session must never be able to change: it
// would put a server into every LATER session's CLI. The only writer is the
// full-scope settings route; a session reaches Mullion through the control
// socket's ops and the MCP tools, so neither may touch settings.
const ROOT = path.resolve(import.meta.dirname, "../..");
const walk = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

describe("who can change settings.mcpServers", () => {
  it("no control-socket op, hook route or MCP tool writes settings", () => {
    const files = [
      ...walk(path.join(ROOT, "src/mcp")),
      ...fs
        .readdirSync(path.join(ROOT, "src/plugins"))
        .filter((f) => f.startsWith("control-socket") || f === "hooks.ts")
        .map((f) => path.join(ROOT, "src/plugins", f)),
    ];
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      // The one exception (#5062) PATCHes the route, one listed setting at a
      // time; test/services/agent-settings.test.ts keeps mcpServers refused.
      const banned = file.endsWith("control-socket-ops-settings.ts")
        ? /applySettingsPatch|mcpServers/
        : /applySettingsPatch|\/api\/settings|mcpServers/;
      expect(text, file).not.toMatch(banned);
    }
  });

  it("the only server-side writer of settings.mcpServers is the settings route and its service", () => {
    const writers = walk(path.join(ROOT, "src"))
      .filter((f) => f.endsWith(".ts") || f.endsWith(".mjs"))
      .filter((f) => /applySettingsPatch\(/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(ROOT, f))
      .sort();
    expect(writers).toEqual([
      "src/routes/bundle-sync.ts",
      "src/routes/settings.ts",
      "src/services/settings.ts",
    ]);
  });
});

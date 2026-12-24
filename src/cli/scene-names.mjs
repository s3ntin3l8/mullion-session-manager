// The visual check's scene names of the checkout an issue is being written in,
// for `mullion issue lint` and the `lint_issue` MCP tool: both run there, the
// Mullion server may not (a remote host).

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * The check scenes of `visual/scenes.json` in the git checkout holding `cwd`,
 * or undefined where there is none (or it can't be read). Same filter as the
 * shared visual check: the `check` tag, on by default, and no loop-only scene.
 */
export function readSceneNames(cwd = process.cwd()) {
  let dir = path.resolve(cwd);
  for (;;) {
    const config = path.join(dir, "visual", "scenes.json");
    if (existsSync(config)) {
      try {
        return JSON.parse(readFileSync(config, "utf8"))
          .scenes.filter((s) => (s.tags ?? ["check"]).includes("check") && s.stills !== false)
          .map((s) => s.name);
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(dir);
    if (existsSync(path.join(dir, ".git")) || parent === dir) return undefined;
    dir = parent;
  }
}

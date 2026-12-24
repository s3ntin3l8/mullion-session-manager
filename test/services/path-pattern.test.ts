import { describe, it, expect } from "vitest";
import { matchesPathPattern } from "../../src/services/path-pattern.js";
import { DEFAULT_SETTINGS } from "../../src/services/settings.js";

const ignored = (path: string) =>
  DEFAULT_SETTINGS.taskMaster.fileOverlapIgnore.some((p) => matchesPathPattern(path, p));

describe("matchesPathPattern", () => {
  it.each(["README.md", "docs/a/b.md", "visual/scenes.json"])("ignores %s by default", (path) => {
    expect(ignored(path)).toBe(true);
  });

  it.each(["src/readme.ts", "docs/a.mdx", "visual/hooks.mjs"])("counts %s by default", (path) => {
    expect(ignored(path)).toBe(false);
  });

  it.each([
    ["src/a.ts", "src/*.ts", true],
    ["src/b/a.ts", "src/*.ts", false],
    ["src/b/a.ts", "src/**", true],
    ["a/x/b/y/b/c", "a/**/b/c", true],
    ["app/[id]/a.{x}", "app/[id]/a.{x}", true],
    ["app/i/a.x", "app/[id]/a.{x}", false],
    ["src/a.ts", "src/a?ts", false],
  ])("%s against %s is %s", (path, pattern, expected) => {
    expect(matchesPathPattern(path, pattern)).toBe(expected);
  });
});

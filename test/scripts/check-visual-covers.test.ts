// scripts/check-visual-covers.mjs keeps visual/covers.json true to the tree
// (issue #4292). Driven against a throwaway git repo per test, because the
// script reads its patterns with `git ls-files`.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { gitEnv } from "../../scripts/git-env.mjs";

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../../scripts/check-visual-covers.mjs", import.meta.url));

describe("check-visual-covers.mjs", () => {
  let root: string;
  const scenes = ["a", "b", "c", "d", "e", "f"];

  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env: gitEnv() });

  function write(relPath: string, content = "x"): void {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git("add", relPath);
  }

  const run = (covers: unknown) => {
    write("visual/covers.json", JSON.stringify(covers));
    return execFileAsync(process.execPath, [SCRIPT, root]);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "visual-covers-test-"));
    git("init", "-q");
    const check = scenes.map((name) => ({ name, tags: ["check"] }));
    write(
      "visual/scenes.json",
      JSON.stringify({
        scenes: [
          ...check,
          { name: "audit-only", tags: ["audit"] },
          { name: "loop-only", tags: ["check"], stills: false },
          { name: "untagged" },
        ],
      }),
    );
    write("src/Page.tsx");
    write("src/deep/Other.tsx");
    write("src/Page.test.tsx");
    write("src/test/harness.ts");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("passes when every pattern matches, with git's glob meaning", async () => {
    const { stdout } = await run({ a: ["src/Page.tsx"], b: ["src/**/Other.tsx"] });

    expect(stdout).toContain("2 scenes, 2 files");
  });

  it.each([
    ["a key that is no scene", { nope: ["src/Page.tsx"] }, '"nope" is not a scene'],
    ["a scene not tagged check", { "audit-only": ["src/Page.tsx"] }, '"audit-only" is not a scene'],
    ["a scene without stills", { "loop-only": ["src/Page.tsx"] }, '"loop-only" is not a scene'],
    ["a pattern that matches nothing", { a: ["src/Gone.tsx"] }, "matches no tracked file"],
    ["a `*` that would cross a directory", { a: ["*.tsx"] }, "matches no tracked file"],
    ["a test file", { a: ["src/Page.test.tsx"] }, "matches test files only"],
    ["a test helper", { a: ["src/test/*"] }, "matches test files only"],
    ["a path with ..", { a: ["../x"] }, 'contains ".."'],
    ["a wrong shape", { a: "src/Page.tsx" }, "must be an object"],
    ["a top-level boolean", true, "must be an object"],
    ["a top-level number", 5, "must be an object"],
  ])("fails on %s", async (_name, covers, message) => {
    await expect(run(covers)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(message),
    });
  });

  it("takes a scene with no tags as a check scene", async () => {
    const { stdout } = await run({ untagged: ["src/Page.tsx"] });

    expect(stdout).toContain("1 scenes, 1 files");
  });

  it("fails after a listed file is renamed", async () => {
    git("mv", "src/Page.tsx", "src/Screen.tsx");

    await expect(run({ a: ["src/Page.tsx"] })).rejects.toMatchObject({
      stderr: expect.stringContaining('"a": "src/Page.tsx" matches no tracked file'),
    });
  });

  it("allows a file in 5 scenes and fails at 6", async () => {
    const listed = (names: string[]) =>
      Object.fromEntries(names.map((name) => [name, ["src/Page.tsx"]]));

    await expect(run(listed(scenes.slice(0, 5)))).resolves.toBeDefined();
    await expect(run(listed(scenes))).rejects.toMatchObject({
      stderr: expect.stringContaining("src/Page.tsx adds 6 scenes"),
    });
  });
});

// Keeps the two hand-written boundary lists complete (#4242): the backend tests
// in `check:frontend-readers`, and the files outside frontend/ that
// ci-changed-workspaces.mjs counts as frontend. It recognises the path shapes
// the tree uses today, not every way of building one.
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classify } from "../../scripts/ci-changed-workspaces.mjs";
import { gitEnv } from "../../src/services/git-env.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const tracked = (dir: string) =>
  execFileSync("git", ["ls-files", "-z", "--", dir], {
    cwd: REPO_ROOT,
    env: gitEnv(),
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => /\.(ts|tsx|mts|js|mjs)$/.test(file) && existsSync(REPO_ROOT + file));

const read = (file: string) => readFileSync(REPO_ROOT + file, "utf8");

describe("ci-changed-workspaces.mjs boundary lists", () => {
  it("runs every backend test that reads frontend/ in check:frontend-readers", () => {
    // `"../../frontend/…"` or `join(REPO_ROOT, "frontend", …)`. A lower-case
    // `root` is a temp fixture tree and does not count.
    const readsFrontend =
      /["'`](\.\.\/){2,}frontend\/|\b(REPO_ROOT|__dirname)\s*,\s*["'](\.\.\/)*frontend\b/;
    const script: string = JSON.parse(read("package.json")).scripts["check:frontend-readers"];
    const readers = tracked("test").filter((file) => readsFrontend.test(read(file)));

    expect(readers.length).toBeGreaterThan(0);
    expect(readers.filter((file) => !script.split(" ").includes(file))).toEqual([]);
  });

  it("runs the frontend suite for every file frontend/ reaches outside itself", () => {
    const outside = new Set<string>();
    for (const file of tracked("frontend")) {
      for (const [, specifier] of read(file).matchAll(/["'`]((?:\.\.\/)+[^"'`\n]*)["'`]/g)) {
        const target = path.posix.join(path.posix.dirname(file), specifier.split("?")[0]);
        if (target.startsWith("frontend/") || target.startsWith("..")) continue;
        // ESM specifiers name `.js` for a `.ts` source.
        const found = [target, target.replace(/\.js$/, ".ts")].find(
          (candidate) =>
            existsSync(REPO_ROOT + candidate) && statSync(REPO_ROOT + candidate).isFile(),
        );
        if (found) outside.add(found);
      }
    }

    expect(outside.size).toBeGreaterThan(0);
    expect([...outside].filter((file) => !classify([file]).frontend)).toEqual([]);
  });
});

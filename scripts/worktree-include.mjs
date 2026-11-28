#!/usr/bin/env node
// `make wt`'s copy step: `node scripts/worktree-include.mjs <new-worktree>`
// copies what this repo's `.worktreeinclude` lists (the gitignored `.env` a
// dev server needs to boot) from the MAIN checkout into the new worktree —
// not from whichever worktree `make wt` happened to run in, which may not
// have them. The rules and the copy are src/hooks/worktree-include.mjs's,
// shared with Claude Code's worktree hook and Mullion's own worktrees.
//
// Prints what it copied (names only, never contents). Exits non-zero only on
// a usage error or when the target is not a directory; anything it cannot
// copy is skipped, as everywhere else.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyWorktreeInclude } from "../src/hooks/worktree-include.mjs";
import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.mjs";

/** The main checkout's root for the repository `cwd` is in. */
export function mainCheckoutRoot(cwd) {
  const common = execFileSync(
    "git",
    [...GIT_NO_AUTO_GC, "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8", env: gitEnv() },
  ).trim();
  return path.dirname(common);
}

/** Copies the main checkout's `.worktreeinclude` entries into `dest`. */
export function run(dest, { cwd = process.cwd(), log = console.log } = {}) {
  const target = path.resolve(cwd, dest);
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${target} is not a directory`);
  }
  const root = mainCheckoutRoot(target);
  const copied = copyWorktreeInclude(root, target);
  for (const rel of copied) log(`worktree-include: copied ${rel} from ${root}`);
  return copied;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const dest = process.argv[2];
  if (!dest) {
    console.error(
      `usage: node ${path.relative(process.cwd(), fileURLToPath(import.meta.url))} <worktree>`,
    );
    process.exit(2);
  }
  try {
    run(dest);
  } catch (err) {
    console.error(`worktree-include: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

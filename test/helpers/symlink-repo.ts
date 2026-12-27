import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";

// Not project-setup-fixture.ts: that one imports scaffold-generate.js, which a
// suite mocking bundle-sync.js must not load ahead of its own mocks.
function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
}

export function initRepoWithReadme(cwd: string) {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(cwd, "README.md"), "# test repo\n");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "initial commit", "--no-verify"]);
}

/** A symlink as a clone would check it out. `type` only matters on Windows. */
export function link(repo: string, relPath: string, target: string, type: "file" | "dir" = "file") {
  const linkPath = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, type);
}

/** Commits everything in `repo`, links as links (mode 120000) on Windows too. */
export function commitAll(repo: string) {
  git(repo, ["config", "core.symlinks", "true"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "links", "--no-verify"]);
}

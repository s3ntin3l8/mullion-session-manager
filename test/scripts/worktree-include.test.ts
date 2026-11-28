// `make wt`'s copy step: what the main checkout's `.worktreeinclude` lists
// lands in the new worktree, from the MAIN checkout even when the command runs
// from another worktree, and the worktree stays clean.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitEnv } from "../../src/services/git-env.js";
import { mainCheckoutRoot, run } from "../../scripts/worktree-include.mjs";

const SCRIPT = path.resolve("scripts/worktree-include.mjs");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
}

let tmp: string;
let repo: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-include-script-")));
  repo = path.join(tmp, "repo");
  git(tmp, ["init", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n.wt/\n");
  fs.writeFileSync(path.join(repo, ".worktreeinclude"), "# dev secrets\n.env\n");
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init", "--no-verify"]);
  fs.writeFileSync(path.join(repo, ".env"), "SECRET=1");
  fs.chmodSync(path.join(repo, ".env"), 0o600);
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("scripts/worktree-include.mjs", () => {
  it("copies from the main checkout, keeps the mode, and leaves the worktree clean", () => {
    const first = path.join(repo, ".wt", "first");
    const second = path.join(repo, ".wt", "second");
    git(repo, ["worktree", "add", first, "-b", "first"]);
    git(repo, ["worktree", "add", second, "-b", "second"]);
    expect(mainCheckoutRoot(second)).toBe(repo);

    const logged: string[] = [];
    // Run from inside another worktree, as `make wt` from a `.wt/` checkout would.
    expect(run(second, { cwd: first, log: (l: string) => logged.push(l) })).toEqual([".env"]);
    expect(fs.readFileSync(path.join(second, ".env"), "utf8")).toBe("SECRET=1");
    expect(fs.statSync(path.join(second, ".env")).mode & 0o777).toBe(0o600);
    expect(git(second, ["status", "--porcelain"])).toBe("");
    // Names only, never contents.
    expect(logged.join("\n")).not.toContain("SECRET");
  });

  it("does not overwrite an existing file", () => {
    const wt = path.join(repo, ".wt", "wt");
    git(repo, ["worktree", "add", wt, "-b", "wt"]);
    fs.writeFileSync(path.join(wt, ".env"), "MINE=1");
    expect(run(wt, { log: () => {} })).toEqual([]);
    expect(fs.readFileSync(path.join(wt, ".env"), "utf8")).toBe("MINE=1");
  });

  it("refuses a target that is not a directory", () => {
    expect(() => run(path.join(tmp, "nope"))).toThrow(/is not a directory/);
  });

  it("runs as a script, and explains its usage without an argument", () => {
    const wt = path.join(repo, ".wt", "cli");
    git(repo, ["worktree", "add", wt, "-b", "cli"]);
    const ok = spawnSync(process.execPath, [SCRIPT, wt], { encoding: "utf8", env: gitEnv() });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("copied .env");
    expect(fs.existsSync(path.join(wt, ".env"))).toBe(true);

    const usage = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env: gitEnv() });
    expect(usage.status).toBe(2);
    expect(usage.stderr).toMatch(/usage:/);

    const bad = spawnSync(process.execPath, [SCRIPT, path.join(tmp, "nope")], {
      encoding: "utf8",
      env: gitEnv(),
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/not a directory/);
  });
});

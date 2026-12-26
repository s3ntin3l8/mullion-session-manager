import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PULL_TARGET_REF } from "../../src/services/git-pull-interrupted.js";
import { gitEnv } from "../../src/services/git-env.js";

export type CutOffRepo = ReturnType<typeof cutOffRepo>;

/** A clone one commit behind its upstream. That commit changes `a.txt`,
 * `b.txt` and `zz.txt`, adds `dir/new.txt` and deletes `gone.txt`; `keep.txt`
 * stays as it is, as does `link`, a symlink to it that only `symlink` adds. */
export function cutOffRepo({ symlink = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-cut-off-"));
  const remote = path.join(root, "remote");
  const clone = path.join(root, "clone");
  const run = (cwd: string, args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
  const git = (args: string[]) => run(clone, args);
  const writeIn = (cwd: string, file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  };
  const write = (file: string, content: string) => writeIn(clone, file, content);
  const commit = (message: string) => {
    run(remote, ["add", "-A"]);
    run(remote, ["commit", "-qm", message, "--no-verify"]);
    return run(remote, ["rev-parse", "HEAD"]);
  };

  fs.mkdirSync(remote);
  run(remote, ["init", "-q", "-b", "main"]);
  run(remote, ["config", "core.autocrlf", "false"]);
  for (const name of ["a", "b", "gone", "keep"]) writeIn(remote, `${name}.txt`, `${name}1\n`);
  writeIn(remote, "zz.txt", "z1\n");
  const symlinks = symlink ? ["-c", "core.symlinks=true"] : [];
  if (symlink) {
    run(remote, ["config", "core.symlinks", "true"]);
    fs.symlinkSync("keep.txt", path.join(remote, "link"));
  }
  const base = commit("base");
  run(root, ["clone", "-q", "-c", "core.autocrlf=false", ...symlinks, remote, clone]);
  writeIn(remote, "a.txt", "a2\n");
  writeIn(remote, "b.txt", "b2\n");
  writeIn(remote, "zz.txt", "z2\n");
  writeIn(remote, "dir/new.txt", "new\n");
  fs.rmSync(path.join(remote, "gone.txt"));
  const target = commit("next");

  return {
    root,
    clone,
    base,
    target,
    git,
    write,
    /** One more upstream commit on top of `target`. */
    commitUpstream(files: Record<string, string>) {
      for (const [file, content] of Object.entries(files)) writeIn(remote, file, content);
      return commit("more");
    },
    read: (file: string) => fs.readFileSync(path.join(clone, file), "utf8"),
    /** The recorded pull target, or "". */
    record: () => git(["for-each-ref", "--format=%(objectname)", PULL_TARGET_REF]),
    /** The state a killed merge leaves: recorded, part of the files written. */
    halfPull() {
      git(["fetch", "-q"]);
      git(["update-ref", PULL_TARGET_REF, target]);
      write("a.txt", "a2\n");
      write("dir/new.txt", "new\n");
      fs.rmSync(path.join(clone, "gone.txt"));
    },
    remove: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }),
  };
}

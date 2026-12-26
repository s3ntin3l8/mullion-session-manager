import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { runGitPull } from "../../src/services/git-pull.js";
import { PULL_TARGET_REF } from "../../src/services/git-pull-interrupted.js";
import { cutOffRepo, type CutOffRepo } from "../helpers/git-cut-off-pull.js";

describe("a pull that was cut off (#4549)", () => {
  let repo: CutOffRepo;

  beforeEach(() => {
    repo = cutOffRepo();
  });
  afterEach(() => {
    repo.remove();
  });

  const finish = (confirm?: string[]) => runGitPull(repo.clone, { finish: { confirm } });
  const expectAtUpstream = () => {
    expect(repo.git(["status", "--porcelain"])).toBe("");
    expect(repo.git(["rev-parse", "HEAD"])).toBe(repo.target);
    expect(repo.record()).toBe("");
  };

  it("is reported by the pull that hits the limit and by the next one, and finishes", async () => {
    // git writes the files in order, then blocks on the last one.
    repo.git(["config", "filter.slow.smudge", "sleep 20; cat"]);
    repo.write(".git/info/attributes", "zz.txt filter=slow\n");

    const cut = await runGitPull(repo.clone, { mergeTimeoutMs: 4_000 });
    expect(cut).toMatchObject({ pulled: false, reason: "interrupted" });
    expect(repo.read("a.txt")).toBe("a2\n");
    expect(repo.git(["rev-parse", "HEAD"])).toBe(repo.base);
    expect(repo.record()).toBe(repo.target);
    repo.git(["config", "--unset", "filter.slow.smudge"]);

    expect(await runGitPull(repo.clone)).toMatchObject({ pulled: false, reason: "interrupted" });
    expect(await finish()).toEqual({ pulled: true, branch: "main" });
    expectAtUpstream();
    expect(repo.read("zz.txt")).toBe("z2\n");
  }, 60_000);

  it("leaves no lock behind when the limit hits before anything is written", async () => {
    // Undo the deletion, and make the first write one of a new file.
    repo.commitUpstream({ "gone.txt": "gone1\n", "0.txt": "0\n" });
    repo.git(["config", "filter.slow.smudge", "sleep 20; cat"]);
    repo.write(".git/info/attributes", "0.txt filter=slow\n");

    const cut = await runGitPull(repo.clone, { mergeTimeoutMs: 4_000 });
    expect(cut).toMatchObject({ reason: "pull-failed", detail: "git merge timed out" });
    expect(fs.existsSync(path.join(repo.clone, ".git", "index.lock"))).toBe(false);
    expect(repo.record()).toBe("");
    repo.git(["config", "--unset", "filter.slow.smudge"]);

    expect(await runGitPull(repo.clone)).toMatchObject({ pulled: true });
  }, 60_000);

  it.each([
    ["edited", () => repo.write("keep.txt", "mine\n")],
    ["deleted", () => fs.rmSync(path.join(repo.clone, "keep.txt"))],
  ])("is dirty-tree with an assume-unchanged file %s outside the pull", async (_name, change) => {
    repo.halfPull();
    repo.git(["update-index", "--assume-unchanged", "keep.txt"]);
    change();
    for (const result of [await runGitPull(repo.clone), await finish([])]) {
      expect(result).toMatchObject({ pulled: false, reason: "dirty-tree" });
    }
    expect(repo.git(["rev-parse", "HEAD"])).toBe(repo.base);
  });

  // Windows has no executable bit and needs a privilege for symlinks.
  it.skipIf(process.platform === "win32").each([
    ["made executable", (file: string) => fs.chmodSync(file, 0o755)],
    [
      "replaced by a link with its content as the target",
      (file: string) => {
        fs.rmSync(file);
        fs.symlinkSync("keep1\n", file);
      },
    ],
  ])("is dirty-tree with an assume-unchanged file %s", async (_name, change) => {
    repo.halfPull();
    repo.git(["update-index", "--assume-unchanged", "keep.txt"]);
    change(path.join(repo.clone, "keep.txt"));
    expect(await finish([])).toMatchObject({ pulled: false, reason: "dirty-tree" });
    expect(repo.git(["rev-parse", "HEAD"])).toBe(repo.base);
  });

  // Windows needs a privilege for symlinks.
  describe.skipIf(process.platform === "win32")("with an assume-unchanged symlink", () => {
    let link: string;

    beforeEach(() => {
      repo.remove();
      repo = cutOffRepo({ symlink: true });
      repo.halfPull();
      repo.git(["update-index", "--assume-unchanged", "link"]);
      link = path.join(repo.clone, "link");
    });

    it.each([
      ["untouched", () => {}],
      [
        "checked out as a file with core.symlinks off",
        () => {
          repo.git(["config", "--replace-all", "core.symlinks", "false"]);
          fs.rmSync(link);
          repo.write("link", "keep.txt");
        },
      ],
    ])("finishes with it %s", async (_name, change) => {
      change();
      expect(await finish()).toEqual({ pulled: true, branch: "main" });
      expect(repo.git(["rev-parse", "HEAD"])).toBe(repo.target);
    });

    it.each([
      ["retargeted", () => fs.symlinkSync("a.txt", link)],
      ["replaced by a regular file", () => repo.write("link", "keep.txt")],
    ])("is dirty-tree with it %s", async (_name, change) => {
      fs.rmSync(link);
      change();
      expect(await finish([])).toMatchObject({ pulled: false, reason: "dirty-tree" });
      expect(repo.git(["rev-parse", "HEAD"])).toBe(repo.base);
    });
  });

  it("finishes past an untouched assume-unchanged file", async () => {
    repo.halfPull();
    repo.git(["update-index", "--assume-unchanged", "keep.txt"]);
    expect(await finish()).toEqual({ pulled: true, branch: "main" });
    expectAtUpstream();
  });

  it("lists a truncated and an empty file, and overwrites them only once named", async () => {
    repo.halfPull();
    repo.write("a.txt", "a");
    repo.write("dir/new.txt", "");

    for (const confirm of [undefined, ["a.txt"], ["a.txt", "dir/new.txt", "b.txt"]]) {
      expect(await finish(confirm)).toMatchObject({
        pulled: false,
        reason: "interrupted",
        files: ["a.txt", "dir/new.txt"],
      });
      expect(repo.read("a.txt")).toBe("a");
      expect(repo.read("dir/new.txt")).toBe("");
    }

    expect(await finish(["dir/new.txt", "a.txt"])).toMatchObject({ pulled: true });
    expectAtUpstream();
  });

  it.each([
    ["an edit outside the pull", () => repo.write("keep.txt", "mine\n")],
    ["an untracked file outside the pull", () => repo.write("mine.txt", "mine\n")],
    ["a staged change", () => repo.git(["add", "a.txt"])],
    ["an intent-to-add", () => repo.git(["add", "-N", "dir/new.txt"])],
  ])("is dirty-tree with %s, and finishing is refused", async (_name, change) => {
    repo.halfPull();
    change();
    for (const result of [await runGitPull(repo.clone), await finish()]) {
      expect(result).toMatchObject({ pulled: false, reason: "dirty-tree" });
    }
    expect(repo.git(["rev-parse", "HEAD"])).toBe(repo.base);
    expect(repo.read("a.txt")).toBe("a2\n");
  });

  it("lists an ignored file that stands where the pull puts a file or a directory", async () => {
    repo.halfPull();
    fs.rmSync(path.join(repo.clone, "dir"), { recursive: true });
    repo.write(".git/info/exclude", "/dir\n");
    repo.write("dir", "mine\n");
    expect(await finish()).toMatchObject({ files: ["dir"] });

    fs.rmSync(path.join(repo.clone, "dir"));
    repo.write(".git/info/exclude", "secret\n");
    repo.write("dir/new.txt/secret", "mine\n");
    expect(await finish()).toMatchObject({ files: ["dir/new.txt/secret"] });
    expect(repo.read("dir/new.txt/secret")).toBe("mine\n");
  });

  it("does not take line-ending conversion for a change", async () => {
    repo.git(["config", "core.autocrlf", "true"]);
    for (const file of ["a.txt", "b.txt"]) fs.rmSync(path.join(repo.clone, file));
    repo.git(["checkout", "--", "a.txt", "b.txt"]);
    repo.halfPull();
    expect(repo.read("b.txt")).toBe("b1\r\n");
    expect(await finish()).toEqual({ pulled: true, branch: "main" });
    expectAtUpstream();
  });

  it("works from a subdirectory of the checkout", async () => {
    repo.halfPull();
    repo.write("a.txt", "mine\n");
    expect(await finish()).toMatchObject({ files: ["a.txt"] });
  });

  it("removes a stale record once the tree is clean", async () => {
    repo.git(["update-ref", PULL_TARGET_REF, repo.base]);
    repo.git(["reset", "--hard", repo.base]);
    expect(await runGitPull(repo.clone)).toEqual({ pulled: true, branch: "main" });
    expectAtUpstream();
  });

  it("keeps each linked worktree's record its own", async () => {
    repo.halfPull();
    const linked = path.join(repo.root, "linked");
    repo.git(["worktree", "add", "-q", "-b", "side", linked, repo.base]);
    repo.git(["branch", "-u", "origin/main", "side"]);
    expect(await runGitPull(linked)).toMatchObject({ pulled: true });
    expect(repo.record()).toBe(repo.target);
  });

  it("keeps no record when the merge is refused and the tree stays clean", async () => {
    repo.write("own.txt", "own\n");
    repo.git(["add", "-A"]);
    repo.git(["commit", "-qm", "own", "--no-verify"]);
    expect(await runGitPull(repo.clone)).toMatchObject({ reason: "not-fast-forward" });
    expect(repo.record()).toBe("");
  });
});

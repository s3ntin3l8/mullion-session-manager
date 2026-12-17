import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  resolveDefaultBaseRefWithFetch,
  summarizeFetchFailure,
} from "../../src/services/git-refs.js";
import { gitEnv } from "../../src/services/git-env.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString("utf8").trim();
}

function commit(cwd: string, file: string, message: string): string {
  fs.writeFileSync(path.join(cwd, file), message);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", message, "--no-verify"]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

describe("resolveDefaultBaseRefWithFetch's fetch of origin", () => {
  let root: string;
  let origin: string;
  let work: string;
  let clone: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "git-refs-fetch-test-"));
    origin = path.join(root, "origin.git");
    work = path.join(root, "work");
    clone = path.join(root, "clone");
    fs.mkdirSync(origin);
    git(origin, ["init", "--bare", "-b", "main"]);
    fs.mkdirSync(work);
    git(work, ["init", "-b", "main"]);
    git(work, ["remote", "add", "origin", origin]);
    commit(work, "a.txt", "initial");
    git(work, ["push", "origin", "main"]);
    git(root, ["clone", origin, clone]);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fetches the default branch and not another branch's new objects", async () => {
    const mainTip = commit(work, "b.txt", "main moves");
    git(work, ["push", "origin", "main"]);
    git(work, ["checkout", "-b", "big"]);
    const bigTip = commit(work, "big.txt", "big branch");
    git(work, ["push", "origin", "big"]);

    const result = await resolveDefaultBaseRefWithFetch(clone);

    expect(result).toEqual({ ref: "origin/main", fetched: true });
    expect(git(clone, ["rev-parse", "origin/main"])).toBe(mainTip);
    expect(() => git(clone, ["cat-file", "-e", `${bigTip}^{commit}`])).toThrow();
    expect(git(clone, ["for-each-ref", "refs/remotes/origin/big"])).toBe("");
  });

  it("falls back to the full fetch when the default branch was renamed on origin", async () => {
    git(work, ["checkout", "-b", "trunk"]);
    const trunkTip = commit(work, "t.txt", "trunk");
    git(work, ["push", "origin", "trunk"]);
    git(origin, ["symbolic-ref", "HEAD", "refs/heads/trunk"]);
    git(origin, ["branch", "-D", "main"]);

    const result = await resolveDefaultBaseRefWithFetch(clone);

    expect(result.fetched).toBe(true);
    expect(result.fetchError).toBeUndefined();
    expect(git(clone, ["rev-parse", "origin/trunk"])).toBe(trunkTip);
  });

  it("says why an unreachable origin could not be fetched", async () => {
    fs.rmSync(origin, { recursive: true, force: true });

    const result = await resolveDefaultBaseRefWithFetch(clone);

    expect(result.fetched).toBe(false);
    expect(result.fetchError).toEqual(expect.any(String));
    expect(result.fetchError!.length).toBeGreaterThan(0);
    expect(result.fetchError!.length).toBeLessThanOrEqual(200);
  });
});

describe("summarizeFetchFailure", () => {
  const outcome = (over: Partial<Parameters<typeof summarizeFetchFailure>[0]>) => ({
    stderr: "",
    code: 128,
    timedOut: false,
    spawnError: null,
    ...over,
  });

  it("redacts URL userinfo from the last stderr line", () => {
    const secret = ["s3", "cret"].join("");
    const text = summarizeFetchFailure(
      outcome({
        stderr: `warning: x\nfatal: unable to access 'http://user:${secret}@host/x.git/'\n`,
      }),
      30_000,
    );
    expect(text).toContain("unable to access");
    expect(text).not.toContain(secret);
    expect(text).toContain("[redacted]@host");
  });

  it("names the timeout when git was killed", () => {
    expect(summarizeFetchFailure(outcome({ timedOut: true, code: null }), 30_000)).toBe(
      "timed out after 30 s",
    );
  });

  it("caps the length and falls back to the exit code on empty stderr", () => {
    expect(summarizeFetchFailure(outcome({ stderr: "x".repeat(500) }), 30_000).length).toBe(200);
    expect(summarizeFetchFailure(outcome({ code: 1 }), 30_000)).toBe(
      "git fetch exited with code 1",
    );
  });
});

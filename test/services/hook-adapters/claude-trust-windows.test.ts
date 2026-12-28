import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitEnv } from "../../../src/services/git-env.js";
import { mergeClaudeTrustedPath } from "../../../src/services/hook-adapters/claude-trust.js";

// Real NTFS behaviour: an open handle refusing the rename, the lock directory,
// and the keys for real git answers. The key rules are Claude Code's, recorded
// in docs/multi-host.md, "Windows agents".

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { env: gitEnv(), stdio: "ignore" });

const bothDrives = (p: string) =>
  [p[0]!.toUpperCase(), p[0]!.toLowerCase()].map((d) => d + p.slice(1).replaceAll("\\", "/"));
const lowerDrive = (p: string) => p[0]!.toLowerCase() + p.slice(1);

describe.skipIf(process.platform !== "win32")("mergeClaudeTrustedPath on Windows", () => {
  let tmp: string;
  let configPath: string;
  let checkout: string;
  let worktree: string;

  const keys = () => Object.keys(JSON.parse(readFileSync(configPath, "utf8")).projects).sort();
  const leftovers = () => readdirSync(tmp).filter((f) => /\.lock|\.tmp-/.test(f));

  beforeEach(() => {
    // native: the runner's temp dir is reached by an 8.3 short name.
    tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "claude-trust-")));
    configPath = path.join(tmp, ".claude.json");
    writeFileSync(configPath, JSON.stringify({ oauthAccount: { id: "x" }, projects: {} }));
    checkout = path.join(tmp, "Checkout");
    mkdirSync(checkout);
    git(checkout, "init", "-q", "-b", "main");
    git(checkout, "commit", "-q", "--allow-empty", "-m", "init");
    worktree = path.join(checkout, ".mullion-worktrees", "Wt1");
    git(checkout, "worktree", "add", "-q", worktree, "-b", "wt1");
  });

  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const miscased = () => checkout.replace("Checkout", "checkout");

  it.each<[string, () => string, () => string[]]>([
    ["a checkout", () => checkout, () => [checkout]],
    ["a worktree", () => worktree, () => [checkout]],
    ["a lower-case drive letter", () => lowerDrive(worktree), () => [checkout]],
    ["a wrongly-cased checkout", miscased, () => [miscased()]],
    [
      "a wrongly-cased worktree",
      () => worktree.replace("Wt1", "wt1"),
      () => [checkout, worktree.replace("Wt1", "wt1")],
    ],
  ])("writes Claude's keys for %s", (_label, cwd, dirs) => {
    expect(mergeClaudeTrustedPath(cwd(), configPath)).toBe("written");
    expect(keys()).toEqual(dirs().flatMap(bothDrives).sort());
    expect(mergeClaudeTrustedPath(cwd(), configPath)).toBe("already-trusted");
  });

  it("leaves the file byte-identical, and nothing behind, while it is held open", () => {
    const before = readFileSync(configPath);
    const fd = openSync(configPath, "r");
    try {
      expect(() => mergeClaudeTrustedPath(worktree, configPath)).toThrow(/EPERM|EBUSY|EACCES/);
    } finally {
      closeSync(fd);
    }
    expect(readFileSync(configPath)).toEqual(before);
    expect(leftovers()).toEqual([]);
  });

  it("gives up on a held lock and breaks a stale one", () => {
    const lock = `${configPath}.lock`;
    mkdirSync(lock);
    expect(mergeClaudeTrustedPath(worktree, configPath)).toBe("locked");
    expect(existsSync(lock)).toBe(true);

    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(mergeClaudeTrustedPath(worktree, configPath)).toBe("written");
    expect(leftovers()).toEqual([]);
  });
});

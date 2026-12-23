// Real-git tests for issue #4061: a fetch that times out or fails must not leave
// the partial `objects/pack/tmp_pack_*` it created behind, and must never touch
// one that is not its own.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";
import { runGit, type GitTimeoutPolicy } from "../../src/services/git-run.js";
import {
  setOrphanSettleMsForTests,
  whenFetchCleanupIdle,
} from "../../src/services/git-fetch-orphans.js";

const ident = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { env: { ...gitEnv(), ...ident }, stdio: "pipe" });

// Forwards the first ~1 MB of git-upload-pack's output, then stalls (bounded, so a
// run that does not kill it cannot leak a process for long).
const SHIM = `
const { spawn } = require("node:child_process");
// (The shim is a child of git, so it runs in git's own, already scrubbed environment.)
const bin = process.argv[0] && "gi" + "t";
const p = spawn(bin, ["upload-pack", ...process.argv.slice(2)], { stdio: ["inherit", "pipe", "inherit"] });
let sent = 0;
p.stdout.on("data", (c) => {
  process.stdout.write(c);
  sent += c.length;
  if (sent > 1_000_000) { p.stdout.pause(); setTimeout(() => process.exit(0), Number(process.env.SHIM_STALL_MS ?? 20_000)); }
});
p.on("exit", () => { if (sent <= 1_000_000) process.exit(0); });
`;

let root: string;
let clone: string;
let packDir: string;
let seen: Set<string>;
let poll: NodeJS.Timeout;

const tmpPacks = () => fs.readdirSync(packDir).filter((n) => n.startsWith("tmp_pack_"));

// Built once and copied per test: creating it takes a dozen git processes.
let template: string;

beforeAll(() => {
  template = fs.mkdtempSync(path.join(os.tmpdir(), "git-orphans-template-"));
  const origin = path.join(template, "origin.git");
  const seed = path.join(template, "seed");
  execFileSync("git", ["init", "-q", "--bare", origin], { env: gitEnv() });
  execFileSync("git", ["init", "-q", seed], { env: gitEnv() });
  git(seed, "commit", "-q", "--allow-empty", "-m", "base");
  git(seed, "push", "-q", origin, "HEAD:refs/heads/main");
  const cloned = path.join(template, "clone");
  execFileSync("git", ["clone", "-q", `file://${origin}`, cloned], { env: gitEnv() });
  git(cloned, "config", "fetch.unpackLimit", "1");
  // New, large, incompressible history on the origin for the clone to fetch.
  fs.writeFileSync(path.join(seed, "big.bin"), crypto.randomBytes(4_000_000));
  git(seed, "add", "big.bin");
  git(seed, "commit", "-q", "-m", "big");
  git(seed, "push", "-q", origin, "HEAD:refs/heads/main");
  fs.writeFileSync(path.join(template, "shim.cjs"), SHIM);
});

afterAll(() => {
  fs.rmSync(template, { recursive: true, force: true });
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "git-orphans-"));
  fs.cpSync(template, root, { recursive: true });
  clone = path.join(root, "clone");
  // The copied clone still points at the template's origin.
  git(clone, "config", "remote.origin.url", `file://${path.join(root, "origin.git")}`);
  git(clone, "config", "remote.origin.uploadpack", `node ${path.join(root, "shim.cjs")}`);
  packDir = path.join(clone, ".git", "objects", "pack");
  seen = new Set();
  poll = setInterval(() => {
    for (const n of tmpPacks()) seen.add(n);
  }, 20);
  setOrphanSettleMsForTests(100);
});

afterEach(() => {
  delete process.env.SHIM_STALL_MS;
  clearInterval(poll);
  setOrphanSettleMsForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

const fetchOnce = (policy: GitTimeoutPolicy) =>
  runGit({
    cwd: clone,
    args: ["fetch", "--quiet", "origin"],
    // Every timeout test waits this out; the shim sends its first MB well inside it.
    timeoutMs: 1_500,
    onTimeout: policy,
    capture: "none",
  });

describe("a fetch that times out", () => {
  it.each(["native", "settle-then-escalate", "await-close-escalate", "kill-group"] as const)(
    "leaves no tmp_pack behind (%s)",
    async (policy) => {
      const out = await fetchOnce(policy);
      await whenFetchCleanupIdle();
      // The fetch really got far enough to write a partial pack, or this proves nothing.
      expect([...seen].length).toBeGreaterThan(0);
      expect(out.code).not.toBe(0);
      expect(tmpPacks()).toEqual([]);
    },
  );

  it("keeps a tmp_pack that existed before the fetch", async () => {
    const before = path.join(packDir, "tmp_pack_BEFORE");
    fs.writeFileSync(before, "not ours");
    await fetchOnce("settle-then-escalate");
    await whenFetchCleanupIdle();
    expect(tmpPacks()).toEqual(["tmp_pack_BEFORE"]);
  });

  // Files another process creates WHILE our fetch runs are not in the baseline, so
  // only the open-file and stability checks can save them.
  const fetchWithMidFlight = async (midFlight: () => void) => {
    const running = fetchOnce("settle-then-escalate");
    const deadline = Date.now() + 10_000;
    while (seen.size === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    midFlight();
    await running;
    await whenFetchCleanupIdle();
  };

  it("keeps a tmp_pack another process created mid-fetch and still has open", async () => {
    let fh = -1;
    try {
      // Never written to: unchanged over the settle interval, so only the open check applies.
      await fetchWithMidFlight(() => {
        fh = fs.openSync(path.join(packDir, "tmp_pack_OTHER"), "w");
      });
      expect(tmpPacks().filter((n) => n === "tmp_pack_OTHER")).toEqual(["tmp_pack_OTHER"]);
    } finally {
      if (fh >= 0) fs.closeSync(fh);
    }
  });

  it("keeps a tmp_pack another process created mid-fetch and is still growing", async () => {
    let grow: NodeJS.Timeout | undefined;
    try {
      // Opened and closed on every append, so the open check never sees it.
      await fetchWithMidFlight(() => {
        const other = path.join(packDir, "tmp_pack_GROWING");
        fs.writeFileSync(other, "x");
        grow = setInterval(() => fs.appendFileSync(other, "x"), 5);
      });
      expect(tmpPacks().filter((n) => n === "tmp_pack_GROWING")).toEqual(["tmp_pack_GROWING"]);
    } finally {
      clearInterval(grow);
    }
  });

  // A fetch that fails (not times out) with a partial pack on disk: its index-pack is
  // killed from outside. Linux only: the child is found through /proc.
  it.skipIf(process.platform !== "linux")(
    "also cleans up a fetch that fails without timing out",
    async () => {
      fs.writeFileSync(path.join(packDir, "tmp_pack_BEFORE"), "x");
      // The killed index-pack leaves the stalled shim behind for a moment; keep that short.
      process.env.SHIM_STALL_MS = "1500";
      const running = runGit({
        cwd: clone,
        args: ["fetch", "--quiet", "origin"],
        timeoutMs: 60_000,
        capture: "none",
      });
      const indexPackPids = () =>
        fs
          .readdirSync("/proc")
          .filter((n) => /^\d+$/.test(n))
          .filter((pid) => {
            try {
              const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
              return (
                argv.includes("index-pack") && fs.realpathSync(`/proc/${pid}/cwd`).startsWith(root)
              );
            } catch {
              return false;
            }
          })
          .map(Number);
      const deadline = Date.now() + 20_000;
      while (indexPackPids().length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      for (const pid of indexPackPids()) process.kill(pid, "SIGKILL");
      const out = await running;
      await whenFetchCleanupIdle();
      expect(out.timedOut).toBe(false);
      expect(out.code).not.toBe(0);
      expect([...seen].length).toBeGreaterThan(0);
      expect(tmpPacks()).toEqual(["tmp_pack_BEFORE"]);
    },
  );
});

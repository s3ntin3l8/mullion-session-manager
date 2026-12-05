import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import {
  defaultSpawnGenerationTurn,
  scaffoldGenerateBaseDir,
  wrapWithSandbox,
  ensureSandboxWritablePathsExist,
  isSandboxCapable,
  resetSandboxCapabilityCache,
  buildBwrapSmokeTestInvocation,
  GenerationSpawnError,
  type SandboxCapabilityProbe,
} from "../../src/services/scaffold-generate.js";

const execFileAsync = promisify(execFile);

// Same feature-detection-skip idiom as test/scripts/postinstall.test.ts's
// `describeOnLinux` / test/scripts/self-update.test.ts's `describeOnLinux` /
// test/e2e/opencode-permission-merge.e2e.test.ts's `describeIfOpencode` —
// the live bwrap sections below actually shell out to a real `bwrap`
// binary, so on any host that lacks one (or has one but the kernel/policy
// blocks unprivileged user namespaces — a stock CI runner, most macOS/
// Windows dev boxes, hardened kernels, containers) they skip cleanly
// instead of failing. This machine has a genuinely usable `bwrap` (see the
// PR's own live-verification report), so here they actually run.
//
// Deliberately reuses `buildBwrapSmokeTestInvocation` — the EXACT same
// invocation `isSandboxCapable`'s real probe runs in production — rather
// than hand-rolling a second, simpler bwrap invocation here. A gate built
// from a simpler flag set could open this describe block on a host where
// the bare form works but the fuller production flag set (`--dev`/
// `--proc`/nested `--bind`/`--die-with-parent`) doesn't, causing a
// spurious failure in the "live probe" test below instead of a clean skip.
function probeBwrapUsableSync(): boolean {
  try {
    const { bin, args } = buildBwrapSmokeTestInvocation();
    execFileSync(bin, args, { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}
const describeIfBwrap = probeBwrapUsableSync() ? describe : describe.skip;

describeIfBwrap(
  "live regression check — a fresh, never-before-existing extra writable path still ends up writable (issue #1081's own second live re-check)",
  () => {
    let scratchWorktree: string;
    let freshStateDir: string;

    beforeEach(() => {
      scratchWorktree = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-fresh-worktree-"));
      // A parent dir that exists, but whose child (the "agent state dir")
      // deliberately does NOT — simulating a host where this agent has
      // never run before.
      const freshParent = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-fresh-home-"));
      freshStateDir = path.join(freshParent, ".codex");
      expect(fs.existsSync(freshStateDir)).toBe(false);
    });

    afterEach(() => {
      fs.rmSync(scratchWorktree, { recursive: true, force: true });
      fs.rmSync(path.dirname(freshStateDir), { recursive: true, force: true });
    });

    it("without ensureSandboxWritablePathsExist, --bind-try skips the missing path and the write fails — proves the bug is real", async () => {
      const target = path.join(freshStateDir, "written-by-agent.txt");
      const script = `echo hi > ${JSON.stringify(target)}`;
      const { bin, args } = wrapWithSandbox("/bin/sh", ["-c", script], scratchWorktree, [
        freshStateDir,
      ]);

      // Not EROFS here specifically — `.codex` never existed on the HOST
      // either, so `--bind-try` skips the mount entirely and the path is
      // simply absent inside the sandbox too ("Directory nonexistent"),
      // same as it would be outside any sandbox. This differs from the
      // "write somewhere else entirely on disk" case above (a real EROFS,
      // since that destination DOES exist, read-only, under
      // `--ro-bind / /`) — both are still write failures, which is the
      // property this regression test is protecting: this bug degrades a
      // write into a failure, it doesn't quietly let it through.
      await expect(execFileAsync(bin, args)).rejects.toMatchObject({
        stderr: expect.stringMatching(/read-only file system|directory nonexistent|no such file/i),
      });
      expect(fs.existsSync(target)).toBe(false);
    });

    it("with ensureSandboxWritablePathsExist called first, the same write succeeds — proves the fix", async () => {
      ensureSandboxWritablePathsExist(
        { dirs: [freshStateDir], files: [] },
        path.dirname(freshStateDir),
      );
      expect(fs.existsSync(freshStateDir)).toBe(true);

      const target = path.join(freshStateDir, "written-by-agent.txt");
      const script = `echo hi > ${JSON.stringify(target)}`;
      const { bin, args } = wrapWithSandbox("/bin/sh", ["-c", script], scratchWorktree, [
        freshStateDir,
      ]);

      await execFileAsync(bin, args);
      expect(fs.existsSync(target)).toBe(true);
      expect(fs.readFileSync(target, "utf8").trim()).toBe("hi");
    });
  },
);

describe("isSandboxCapable caching", () => {
  // Both a beforeEach AND an afterEach: this suite's own assertions
  // (`calls` toBe 1) depend on starting from a genuinely empty cache, not
  // merely on ending with one — a stray cached value from a describe block
  // that ran earlier (declaration order, not this block's own fault) would
  // silently make `isSandboxCapable(fakeProbe)`'s first call here a
  // cache hit instead of a real probe invocation, and `calls` would stay
  // 0 instead of reaching 1.
  beforeEach(() => {
    resetSandboxCapabilityCache();
  });

  afterEach(() => {
    resetSandboxCapabilityCache();
  });

  it("only invokes the probe once across repeated calls, until reset", async () => {
    let calls = 0;
    const fakeProbe: SandboxCapabilityProbe = async () => {
      calls += 1;
      return true;
    };

    const first = await isSandboxCapable(fakeProbe);
    const second = await isSandboxCapable(fakeProbe);
    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(calls).toBe(1);

    resetSandboxCapabilityCache();
    const third = await isSandboxCapable(fakeProbe);
    expect(third).toBe(true);
    expect(calls).toBe(2);
  });

  it("caches a false result too, and never throws when the probe itself rejects", async () => {
    let calls = 0;
    const throwingProbe: SandboxCapabilityProbe = async () => {
      calls += 1;
      throw new Error("bwrap not found");
    };

    const first = await isSandboxCapable(throwingProbe);
    const second = await isSandboxCapable(throwingProbe);
    expect(first).toBe(false);
    expect(second).toBe(false);
    expect(calls).toBe(1);
  });

  it("caches a clean 'not usable' result from a probe that resolves false rather than rejecting", async () => {
    let calls = 0;
    const unusableProbe: SandboxCapabilityProbe = async () => {
      calls += 1;
      return false;
    };

    expect(await isSandboxCapable(unusableProbe)).toBe(false);
    expect(await isSandboxCapable(unusableProbe)).toBe(false);
    expect(calls).toBe(1);
  });
});

// Hermes review, PR #1152 — `--dangerously-skip-permissions` (buildInvocation's
// agy case, issue #1130) grants agy real tool access rather than restricting
// it; on a host where bwrap isn't usable, an unsandboxed agy turn would have
// full write/exec as the server user with no CLI-level restriction to fall
// back on (unlike claude's --allowedTools or codex's --sandbox read-only).
// defaultSpawnGenerationTurn fails closed for agy specifically in that case
// rather than silently degrading like the other three agents.
// Under scaffoldGenerateBaseDir() — defaultSpawnGenerationTurn refuses any
// cwd outside it (CodeQL #303) — but never created, so a spawn that gets
// past every guard still fails with a real ENOENT.
const NONEXISTENT_SCRATCH_WORKTREE = path.join(scaffoldGenerateBaseDir(), "nonexistent-worktree");

describe("defaultSpawnGenerationTurn — agy fails closed without a usable sandbox (issue #1130/#1152)", () => {
  beforeEach(() => {
    resetSandboxCapabilityCache();
  });

  afterEach(() => {
    resetSandboxCapabilityCache();
  });

  it("refuses a cwd outside scaffoldGenerateBaseDir() before any spawn (CodeQL #303)", async () => {
    await isSandboxCapable(async () => true);

    for (const cwd of [
      "/some/real/project",
      scaffoldGenerateBaseDir(),
      path.join(scaffoldGenerateBaseDir(), "..", "escaped-worktree"),
    ]) {
      const err: unknown = await defaultSpawnGenerationTurn({
        agentCommand: "claude",
        cwd,
        prompt: "x",
        timeoutMs: 1000,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GenerationSpawnError);
      expect((err as Error).message).toMatch(/refusing to run outside the scratch generation/);
    }
  });

  it("throws GenerationSpawnError for agy when no usable bwrap is available, without ever spawning", async () => {
    await isSandboxCapable(async () => false);

    await expect(
      defaultSpawnGenerationTurn({
        agentCommand: "agy",
        cwd: NONEXISTENT_SCRATCH_WORKTREE,
        prompt: "irrelevant — this must fail before any spawn is attempted",
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/requires a usable bwrap sandbox/);
  });

  it("does NOT fail closed for claude and codex — this guard is agy/opencode-specific", async () => {
    await isSandboxCapable(async () => false);

    // A bogus cwd/bin means these DO still reach execFile and fail there
    // (a real spawn ENOENT, not a pre-flight guard) — asserted on the
    // SAME caught error by checking its message doesn't match the guard's
    // own wording, which is what would actually distinguish "rejected
    // before any spawn was attempted" from "the spawn itself failed" if
    // this guard's `agentCommand` check were ever accidentally broadened.
    for (const agentCommand of ["claude", "codex"]) {
      const err: unknown = await defaultSpawnGenerationTurn({
        agentCommand,
        cwd: NONEXISTENT_SCRATCH_WORKTREE,
        prompt: "x",
        timeoutMs: 1000,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GenerationSpawnError);
      expect((err as Error).message).not.toMatch(/requires a usable bwrap sandbox/);
    }
  });

  // Issue #1153 — opencode has no CLI-level write-restriction flag, so it
  // must fail closed on the no-bwrap fallback, same as agy.
  it("fails closed for opencode when bwrap is not usable", async () => {
    await isSandboxCapable(async () => false);

    const err: unknown = await defaultSpawnGenerationTurn({
      agentCommand: "opencode",
      cwd: NONEXISTENT_SCRATCH_WORKTREE,
      prompt: "irrelevant — this must fail before any spawn is attempted",
      timeoutMs: 5000,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GenerationSpawnError);
    expect((err as Error).message).toMatch(/requires a usable bwrap sandbox/);
    // opencode's own remedy, not the generic "to use this agent here".
    expect((err as Error).message).toMatch(
      /Install\/enable bwrap on this host, or switch to claude\/codex for scaffold generation\./,
    );
  });

  // Issue #1153/1164 — opt-out parity: sandbox: false must ALSO fail
  // closed for opencode, same as agy (issue #1133). The guard must fire
  // identically whether bwrap is merely unusable (above) or sandboxing
  // was explicitly opted out, since opencode has no CLI-level write-
  // restriction flag to fall back on either way.
  it("still fails closed for opencode when the sandbox opt-out is set, even though bwrap IS capable", async () => {
    await isSandboxCapable(async () => true);

    const err: unknown = await defaultSpawnGenerationTurn({
      agentCommand: "opencode",
      cwd: NONEXISTENT_SCRATCH_WORKTREE,
      prompt: "irrelevant — this must fail before any spawn is attempted",
      timeoutMs: 5000,
      sandbox: false,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GenerationSpawnError);
    expect((err as Error).message).toMatch(/requires a usable bwrap sandbox/);
    expect((err as Error).message).toMatch(/explicitly disabled/);
    expect((err as Error).message).toMatch(
      /Re-enable sandboxing on this host, or switch to claude\/codex for scaffold generation\./,
    );
  });

  // Issue #1133 — MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED=false is NOT an
  // escape hatch for agy: this guard must fire identically whether bwrap is
  // merely unusable (above) or sandboxing was explicitly opted out, since
  // bwrap is agy's only containment once --dangerously-skip-permissions is
  // set (this module's own header). `cwd` stays nonexistent so this never
  // reaches a real spawn, the same way the tests above do.
  it("still fails closed for agy when the sandbox opt-out is set, even though bwrap IS capable", async () => {
    await isSandboxCapable(async () => true);

    const err: unknown = await defaultSpawnGenerationTurn({
      agentCommand: "agy",
      cwd: NONEXISTENT_SCRATCH_WORKTREE,
      prompt: "irrelevant — this must fail before any spawn is attempted",
      timeoutMs: 5000,
      sandbox: false,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GenerationSpawnError);
    expect((err as Error).message).toMatch(/requires a usable bwrap sandbox/);
    expect((err as Error).message).toMatch(/explicitly disabled/);
    // agy has no per-agent remedy, so it keeps the generic advice.
    expect((err as Error).message).toMatch(/to use this agent here\./);
    expect((err as Error).message).not.toMatch(/switch to claude\/codex/);
  });

  // The inverse: when sandbox is left at its default (true) and bwrap IS
  // capable, agy must proceed PAST this guard — it reaches a real
  // bwrap-wrapped execFile call instead, which fails for the unrelated
  // reason of a nonexistent cwd (same signal the "does NOT fail closed"
  // test above uses), never this guard's own message.
  it("does NOT fail closed for agy when sandbox defaults to enabled and bwrap IS capable", async () => {
    await isSandboxCapable(async () => true);

    const err: unknown = await defaultSpawnGenerationTurn({
      agentCommand: "agy",
      cwd: NONEXISTENT_SCRATCH_WORKTREE,
      prompt: "x",
      timeoutMs: 1000,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GenerationSpawnError);
    expect((err as Error).message).not.toMatch(/requires a usable bwrap sandbox/);
  });
});

// Issue #1133 — the actual payload of the sandbox opt-out for the three
// non-agy agents: `sandbox: false` must skip `wrapWithSandbox` entirely
// (not just avoid re-probing), even when bwrap IS capable. Node's own
// execFile ENOENT error message names the exact binary it tried to spawn
// ("spawn <bin> ENOENT" — confirmed against a live `execFile` call, not
// assumed), which is a reliable, mock-free way to observe whether
// `defaultSpawnGenerationTurn` resolved to the bare agent binary or to
// `bwrap` wrapping it, without needing to intercept `node:child_process`
// itself. `cwd` stays nonexistent (as in the describe block above) so this
// never reaches a real spawn — `execFile` fails on `cwd` before ever
// touching the network.
describe("defaultSpawnGenerationTurn — sandbox opt-out actually skips wrapWithSandbox for non-agy agents (issue #1133)", () => {
  beforeEach(() => {
    resetSandboxCapabilityCache();
  });

  afterEach(() => {
    resetSandboxCapabilityCache();
  });

  it("sandbox: false runs the bare agent binary, not bwrap, even though bwrap is capable", async () => {
    await isSandboxCapable(async () => true);

    const err: unknown = await defaultSpawnGenerationTurn({
      agentCommand: "claude",
      cwd: NONEXISTENT_SCRATCH_WORKTREE,
      prompt: "x",
      timeoutMs: 1000,
      sandbox: false,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GenerationSpawnError);
    expect((err as Error).message).toMatch(/spawn claude ENOENT/);
    expect((err as Error).message).not.toMatch(/bwrap/);
  });

  it("sandbox omitted (default true) wraps with bwrap when bwrap is capable", async () => {
    await isSandboxCapable(async () => true);

    const err: unknown = await defaultSpawnGenerationTurn({
      agentCommand: "claude",
      cwd: NONEXISTENT_SCRATCH_WORKTREE,
      prompt: "x",
      timeoutMs: 1000,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GenerationSpawnError);
    expect((err as Error).message).toMatch(/spawn bwrap ENOENT/);
  });
});

// Live/integration: actually runs the real default probe (no injected
// fake) against this machine's real `bwrap`. This machine genuinely has
// `bwrap` at /usr/bin/bwrap with unprivileged_userns_clone=1 (confirmed via
// `bwrap --version` / `cat /proc/sys/kernel/unprivileged_userns_clone`
// while implementing this), so this is a real, documented
// live-verification result, not a mocked assertion.
describeIfBwrap("isSandboxCapable — live probe against this machine's real bwrap", () => {
  afterEach(() => {
    resetSandboxCapabilityCache();
  });

  it("reports true on a host that actually has a usable bwrap", async () => {
    resetSandboxCapabilityCache();
    const usable = await isSandboxCapable();
    expect(usable).toBe(true);
  });
});

// Live/integration: actually shells out to real `bwrap` (via
// wrapWithSandbox's own returned invocation) wrapping a trivial fake
// "agent" — a plain shell script, not a mock — that tries to write both
// inside and outside its scratch worktree. This is the issue's own asked-
// for "documented live-verification result": a real EROFS failure for the
// outside write, and a real success for the inside write, produced by
// actually executing bwrap on this box.
describeIfBwrap(
  "live verification — bwrap actually blocks a write outside the scratch worktree",
  () => {
    let scratchWorktree: string;
    let outsideDir: string;

    beforeEach(() => {
      scratchWorktree = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-live-worktree-"));
      outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-live-outside-"));
    });

    afterEach(() => {
      fs.rmSync(scratchWorktree, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    it("blocks a write outside the bound scratch worktree with a read-only-filesystem failure", async () => {
      const outsideTarget = path.join(outsideDir, "pwned.txt");
      const script = `echo pwned > ${JSON.stringify(outsideTarget)}`;
      const { bin, args } = wrapWithSandbox("/bin/sh", ["-c", script], scratchWorktree);

      await expect(execFileAsync(bin, args)).rejects.toMatchObject({
        stderr: expect.stringMatching(/read-only file system/i),
      });
      expect(fs.existsSync(outsideTarget)).toBe(false);
    });

    it("still permits a write inside the punched-out scratch worktree itself", async () => {
      const insideTarget = path.join(scratchWorktree, "agent-output.txt");
      const script = `echo hello-from-inside > ${JSON.stringify(insideTarget)}`;
      const { bin, args } = wrapWithSandbox("/bin/sh", ["-c", script], scratchWorktree);

      await execFileAsync(bin, args);
      expect(fs.existsSync(insideTarget)).toBe(true);
      expect(fs.readFileSync(insideTarget, "utf8").trim()).toBe("hello-from-inside");
    });

    it("execFile's own timeout still kills the whole sandboxed subtree (no orphaned inner process)", async () => {
      // Not just "the outer execFile promise rejected as killed" — that
      // alone doesn't prove the INNER sandboxed process died too (the
      // orphaned-process failure mode --die-with-parent/--unshare-pid exist
      // to prevent). The sandbox has its own PID namespace, so a PID the
      // script writes would be the namespace's, not the host's. Instead the
      // process is found from the host by a unique argv marker in
      // /proc/*/cmdline (`exec sleep` makes the marker the sleep's own argv).
      const marker = `30.${process.pid}${Date.now()}${Math.floor(Math.random() * 1e6)}`;
      const hostHasMarker = (): boolean =>
        fs.readdirSync("/proc").some((entry) => {
          try {
            const argv = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
            return !!argv[0]?.endsWith("sleep") && argv[1] === marker;
          } catch {
            return false; // not a process dir, or it exited mid-scan
          }
        });
      const waitFor = async (want: boolean, ms: number): Promise<boolean> => {
        const end = Date.now() + ms;
        while (hostHasMarker() !== want && Date.now() < end)
          await new Promise((r) => setTimeout(r, 25));
        return hostHasMarker();
      };
      const { bin, args } = wrapWithSandbox(
        "/bin/sh",
        ["-c", `exec sleep ${marker}`],
        scratchWorktree,
      );

      const start = Date.now();
      const running = execFileAsync(bin, args, { timeout: 1500 });
      running.catch(() => {}); // no unhandled rejection while scanning
      // Must be visible BEFORE the timeout, else "gone" below proves nothing.
      expect(await waitFor(true, 1200)).toBe(true);
      await expect(running).rejects.toMatchObject({ killed: true });
      // Generous bound: the 30s sleep did not run to completion.
      expect(Date.now() - start).toBeLessThan(10_000);
      const stillAlive = await waitFor(false, 3000);
      expect(stillAlive).toBe(false);
    });
  },
);

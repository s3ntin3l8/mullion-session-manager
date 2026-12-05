import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import type { FastifyInstance } from "fastify";
import { gitEnv } from "../../src/services/git-env.js";
import { fixtureGit as git, initFixtureRepo as initRepo } from "../helpers/git-fixture-repo.js";
import { LOCAL_HOST_ID } from "../../src/services/host-registry.js";
import {
  generateScaffoldContent,
  isSandboxCapable,
  resetSandboxCapabilityCache,
  DEFAULT_GENERATION_TIMEOUT_MS,
  GenerationOutputError,
  GenerationWorktreeError,
  UnsupportedGenerationAgentError,
  GenerationSpawnError,
  type SpawnGenerationTurn,
} from "../../src/services/scaffold-generate.js";
import { validOutput } from "../helpers/scaffold-generate-fixture.js";

describe("generateScaffoldContent", () => {
  let repoDir: string;
  const fakeApp = {} as FastifyInstance; // never touched on the LOCAL_HOST_ID path

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "scaffold-generate-test-"));
    initRepo(repoDir);
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it("rejects an agent with no non-interactive generation mode wired up, before ever touching git", async () => {
    await expect(
      generateScaffoldContent({
        app: fakeApp,
        hostId: LOCAL_HOST_ID,
        cwd: repoDir,
        slug: "demo",
        agentCommand: "pi",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
      }),
    ).rejects.toThrow(UnsupportedGenerationAgentError);
    // No scratch worktree was ever created for a rejected agent.
    expect(fs.existsSync(path.join(repoDir, ".mullion-worktrees"))).toBe(false);
  });

  it("spawns in a scratch worktree OUTSIDE the project's own directory tree, parses the result, and always tears the worktree down again", async () => {
    let capturedCwd = "";
    const fakeSpawn: SpawnGenerationTurn = async (opts) => {
      capturedCwd = opts.cwd;
      // The worktree genuinely exists and is a real checkout while the
      // "agent" runs in it.
      expect(fs.existsSync(path.join(opts.cwd, "README.md"))).toBe(true);
      expect(opts.cwd).not.toBe(repoDir);
      // Not merely a different path — not NESTED under the project's own
      // cwd at all (see scaffold-generate.ts's own header: this is what
      // makes a relative `cd ../..` escape land somewhere irrelevant
      // rather than back inside the live checkout or the `setup-<slug>`
      // worktree).
      expect(opts.cwd.startsWith(repoDir + path.sep)).toBe(false);
      return validOutput("demo");
    };

    const result = await generateScaffoldContent({
      app: fakeApp,
      hostId: LOCAL_HOST_ID,
      cwd: repoDir,
      slug: "demo",
      agentCommand: "claude",
      seed: {},
      hasSkill: false,
      hasReviewer: false,
      hasScaffoldRegion: false,
      spawn: fakeSpawn,
    });

    expect(result.skill).toContain("Real invariant.");
    expect(result.reviewer).toContain("Read .claude/skills/demo/SKILL.md first.");
    // The scratch worktree used for generation is gone — it never
    // persists, and it was never the same directory as any preview/apply
    // worktree.
    expect(fs.existsSync(capturedCwd)).toBe(false);
  });

  it("checks cited paths against the scratch worktree, not the project checkout (#2932)", async () => {
    const cited = "src/routes/listings.ts";
    const absent = "src/domain/missing.ts";
    fs.mkdirSync(path.join(repoDir, "src/routes"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, cited), "export {}\n");
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "add listings", "--no-verify"]);
    // The checkout is now behind the commit the worktree is cut from.
    fs.rmSync(path.join(repoDir, cited));

    const result = await generateScaffoldContent({
      app: fakeApp,
      hostId: LOCAL_HOST_ID,
      cwd: repoDir,
      slug: "demo",
      agentCommand: "claude",
      seed: {},
      hasSkill: false,
      hasReviewer: false,
      hasScaffoldRegion: false,
      spawn: async () =>
        validOutput("demo").replace(
          "Real invariant.\n",
          `Real invariant. See ${cited} and ${absent}.\n`,
        ),
    });

    // listings.ts exists in the worktree (it is in HEAD) and is gone from
    // the checkout. Only the path missing from both is reported.
    expect(result.missingCitedPaths).toEqual({ missing: 1, cited: 2 });
    expect(result.possiblyGeneric).toBe(false);
    expect(fs.existsSync(path.join(repoDir, cited))).toBe(false);
  });

  describe("instructionsOnly (issue #2320)", () => {
    const region =
      "<<<MULLION_SCAFFOLD_REGION_START>>>\nPointer.\n<<<MULLION_SCAFFOLD_REGION_END>>>\n";
    const none = "<<<MULLION_CONFLICTS_START>>>\nnone\n<<<MULLION_CONFLICTS_END>>>\n";
    const run = (
      over: Partial<Parameters<typeof generateScaffoldContent>[0]>,
      out: string,
      seen: { prompt?: string } = {},
    ) =>
      generateScaffoldContent({
        app: fakeApp,
        hostId: LOCAL_HOST_ID,
        cwd: repoDir,
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: true,
        hasReviewer: true,
        hasScaffoldRegion: true,
        existingInstructions: "report",
        instructionsOnly: true,
        spawn: async (o) => {
          seen.prompt = o.prompt;
          return out;
        },
        ...over,
      });

    it("sends the short prompt, accepts the short output and reports possiblyGeneric false", async () => {
      const seen: { prompt?: string } = {};
      const r = await run({}, region + none, seen);
      expect(seen.prompt).toContain("two things");
      expect(r.skill).toBeUndefined();
      expect(r.reviewer).toBeUndefined();
      expect(r.possiblyGeneric).toBe(false);
    });

    it("is ignored when only the skill exists: the full shape is asked for and required", async () => {
      const seen: { prompt?: string } = {};
      await expect(run({ hasReviewer: false }, region + none, seen)).rejects.toThrow(/skill/);
      expect(seen.prompt).toContain("four things");
    });

    it("is ignored for keep", async () => {
      const seen: { prompt?: string } = {};
      await expect(run({ existingInstructions: "keep" }, region + none, seen)).rejects.toThrow(
        /skill/,
      );
      expect(seen.prompt).toContain("three things");
    });
  });

  it("tears the scratch worktree down even when the spawn throws", async () => {
    let capturedCwd = "";
    const failingSpawn: SpawnGenerationTurn = async (opts) => {
      capturedCwd = opts.cwd;
      throw new Error("agent crashed");
    };

    await expect(
      generateScaffoldContent({
        app: fakeApp,
        hostId: LOCAL_HOST_ID,
        cwd: repoDir,
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
        spawn: failingSpawn,
      }),
    ).rejects.toThrow("agent crashed");

    expect(capturedCwd).not.toBe("");
    expect(fs.existsSync(capturedCwd)).toBe(false);
    // No leftover directories inside the project's own tree either — the
    // worktree was never nested there in the first place.
    expect(fs.existsSync(path.join(repoDir, ".mullion-worktrees"))).toBe(false);
  });

  it("propagates a malformed agent turn as GenerationOutputError, still tearing the worktree down", async () => {
    let capturedCwd = "";
    const malformedSpawn: SpawnGenerationTurn = async (opts) => {
      capturedCwd = opts.cwd;
      return "not the expected shape at all";
    };

    await expect(
      generateScaffoldContent({
        app: fakeApp,
        hostId: LOCAL_HOST_ID,
        cwd: repoDir,
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
        spawn: malformedSpawn,
      }),
    ).rejects.toThrow(GenerationOutputError);

    expect(capturedCwd).not.toBe("");
    expect(fs.existsSync(capturedCwd)).toBe(false);
    expect(fs.existsSync(path.join(repoDir, ".mullion-worktrees"))).toBe(false);
  });

  // Issue #1144, #1159 — the `sandboxed` field on GeneratedScaffoldContent
  // must follow the injected capability probe, not a hardcoded value.
  describe("sandboxed field follows isSandboxCapable", () => {
    beforeEach(() => {
      resetSandboxCapabilityCache();
    });

    afterEach(() => {
      resetSandboxCapabilityCache();
    });

    it("result.sandboxed is true when isSandboxCapable returns true (and sandbox is not opted out)", async () => {
      await isSandboxCapable(async () => true);

      const result = await generateScaffoldContent({
        app: fakeApp,
        hostId: LOCAL_HOST_ID,
        cwd: repoDir,
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
        spawn: async () => validOutput("demo"),
      });

      expect(result.sandboxed).toBe(true);
    });

    it("result.sandboxed is false when isSandboxCapable returns false", async () => {
      await isSandboxCapable(async () => false);

      const result = await generateScaffoldContent({
        app: fakeApp,
        hostId: LOCAL_HOST_ID,
        cwd: repoDir,
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
        spawn: async () => validOutput("demo"),
      });

      expect(result.sandboxed).toBe(false);
    });

    it("result.sandboxed is false when sandbox is explicitly opted out, even though bwrap is capable", async () => {
      await isSandboxCapable(async () => true);

      const result = await generateScaffoldContent({
        app: fakeApp,
        hostId: LOCAL_HOST_ID,
        cwd: repoDir,
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
        sandbox: false,
        spawn: async () => validOutput("demo"),
      });

      expect(result.sandboxed).toBe(false);
    });
  });

  // NOTE on what this test does and doesn't prove: `fakeSpawn` here never
  // actually touches the filesystem — it just returns text — so this only
  // proves generateScaffoldContent's OWN code path never writes into
  // `repoDir` off of that text, i.e. the harness is clean. It is NOT
  // evidence that a REAL agent process is prevented from writing into
  // `repoDir` (nothing in this design chroots/sandboxes the subprocess —
  // see scaffold-generate.ts's own header for the honest version of what
  // is and isn't structurally guaranteed). The real per-agent write
  // restriction (`claude`'s `--allowedTools`, confirmed; the others,
  // unverified) and the worktree's OS-temp-dir placement are what carry
  // the actual weight for a real agent.
  it("the generateScaffoldContent code path itself never writes into the project's real cwd, regardless of what the generation turn's TEXT output claims", async () => {
    const claimsToHaveWrittenElsewhere: SpawnGenerationTurn = async () =>
      validOutput("demo", "(I also helpfully refactored src/index.ts for you)");

    await generateScaffoldContent({
      app: fakeApp,
      hostId: LOCAL_HOST_ID,
      cwd: repoDir,
      slug: "demo",
      agentCommand: "claude",
      seed: {},
      hasSkill: false,
      hasReviewer: false,
      hasScaffoldRegion: false,
      spawn: claimsToHaveWrittenElsewhere,
    });

    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoDir,
      env: gitEnv(),
    })
      .toString()
      .trim();
    expect(status).toBe("");
  });
});

// Issue #1101 — generateScaffoldContent's worktree/spawn lifecycle now
// dispatches per host (LOCAL_HOST_ID above vs. a remote host below) instead
// of always running in this process. Mirrors
// test/integration/multi-host-scaffold-setup.test.ts's own "spy on
// the cached client's own facet (getRemoteHostClient(app, hostId).git /
// .sessions), alongside a real registered host row" pattern
// — a real buildApp() + POST /api/hosts row is needed for
// getRemoteHostClient(app, hostId) to resolve a client at all, but the
// client's own network calls are mocked so no real HTTP round trip (or
// worktree creation) has to happen for this unit-level suite.
describe("generateScaffoldContent — remote-hosted project (issue #1101)", () => {
  async function makeRemoteHost() {
    const { buildApp } = await import("../../src/app.js");
    const app = await buildApp();
    const { seedHostResponse } = await import("../helpers/hosts.js");
    const hostRes = await seedHostResponse(app, {
      name: "gen-remote-test",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = hostRes.json().id as string;
    return { app, hostId };
  }

  it("dispatches the worktree/spawn lifecycle to the remote host via RemoteHostClient, never touching this process's own filesystem", async () => {
    const remoteHostClientModule = await import("../../src/services/remote-host-client.js");
    const { app, hostId } = await makeRemoteHost();

    const baseRefSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).git, "baseRef")
      .mockResolvedValue({ baseRef: "origin/main", sha: "deadbeef" });
    const turnSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).sessions, "runGenerationTurn")
      // Issue #1910 — a remote agent on 0.3.9/0.3.10 (shipped in PR #1134 before
      // PR #1167 added `sandboxed` in 0.3.11) omits `sandboxed` from the "ok"
      // result; GenerationTurnResult marks it optional so this wire shape is
      // valid without a cast, and `turn.sandboxed ?? false` defaults it
      // conservatively to `false`.
      .mockResolvedValue({ outcome: "ok", stdout: validOutput("demo"), sandboxed: true })
      .mockResolvedValueOnce({ outcome: "ok", stdout: validOutput("demo") });

    // A path that genuinely doesn't exist on THIS machine — if
    // generateScaffoldContent's remote branch ever fell through to the
    // LOCAL createWorktree/removeWorktree/deleteBranch functions (the bug
    // this test guards against), it would throw trying to operate against
    // a nonexistent directory, not resolve cleanly with parsed content.
    const fakeRemoteCwd = "/this/path/does/not/exist/on/this/machine";
    const callOpts = {
      app,
      hostId,
      cwd: fakeRemoteCwd,
      slug: "demo",
      agentCommand: "claude",
      seed: {},
      hasSkill: false,
      hasReviewer: false,
      hasScaffoldRegion: false,
    };

    const result = await generateScaffoldContent(callOpts);

    expect(result.skill).toContain("Real invariant.");
    expect(result.reviewer).toContain("Read .claude/skills/demo/SKILL.md first.");
    expect(result.sandboxed).toBe(false);
    // Issue #2554 — an agent build without the canary omits `canary`: reported
    // as unverified, not failed.
    expect(result.canary).toBe(false);
    const second = await generateScaffoldContent(callOpts);
    expect(second.sandboxed).toBe(true);
    expect(second.canary).toBe(false);
    turnSpy.mockResolvedValueOnce({
      outcome: "ok",
      stdout: validOutput("demo"),
      sandboxed: true,
      canary: true,
    });
    expect((await generateScaffoldContent(callOpts)).canary).toBe(true);
    expect(turnSpy).toHaveBeenCalledWith(
      fakeRemoteCwd,
      "demo",
      "origin/main",
      "claude",
      expect.stringContaining("READ-ONLY"),
      DEFAULT_GENERATION_TIMEOUT_MS,
    );

    baseRefSpy.mockRestore();
    turnSpy.mockRestore();
    await app.close();
  });

  it("trusts a remote citedPaths snapshot and falls back when it is absent or empty (#2932)", async () => {
    const remoteHostClientModule = await import("../../src/services/remote-host-client.js");
    const { app, hostId } = await makeRemoteHost();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "remote-cited-"));
    const stdout = validOutput("demo").replace(
      "Real invariant.\n",
      "Real invariant. See src/routes/listings.ts and src/domain/missing.ts.\n",
    );
    const baseRefSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).git, "baseRef")
      .mockResolvedValue({ baseRef: "HEAD", sha: null });
    const turnSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).sessions, "runGenerationTurn")
      .mockResolvedValueOnce({
        outcome: "ok",
        stdout,
        sandboxed: true,
        canary: true,
        citedPaths: [
          { path: "src/routes/listings.ts", exists: true },
          { path: "src/domain/missing.ts", exists: false },
        ],
      })
      .mockResolvedValueOnce({ outcome: "ok", stdout, sandboxed: true, canary: true })
      .mockResolvedValueOnce({
        outcome: "ok",
        stdout,
        sandboxed: true,
        canary: true,
        citedPaths: [],
      });
    const call = () =>
      generateScaffoldContent({
        app,
        hostId,
        cwd,
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
      });

    const snapshotted = await call();
    expect(snapshotted.missingCitedPaths).toEqual({ missing: 1, cited: 2 });
    expect(snapshotted.possiblyGeneric).toBe(false);
    // No field, and an empty list, both mean "this agent did not snapshot":
    // fall back to the checkout, where neither cited path exists.
    for (const fallback of [await call(), await call()]) {
      expect(fallback.missingCitedPaths).toEqual({ missing: 2, cited: 2 });
      expect(fallback.possiblyGeneric).toBe(true);
    }

    baseRefSpy.mockRestore();
    turnSpy.mockRestore();
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("maps a worktree-error outcome from the remote agent to GenerationWorktreeError", async () => {
    const remoteHostClientModule = await import("../../src/services/remote-host-client.js");
    const { app, hostId } = await makeRemoteHost();

    const baseRefSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).git, "baseRef")
      .mockResolvedValue({ baseRef: "HEAD", sha: null });
    const turnSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).sessions, "runGenerationTurn")
      .mockResolvedValue({ outcome: "worktree-error", detail: "not a git repository" });

    await expect(
      generateScaffoldContent({
        app,
        hostId,
        cwd: "/remote/path",
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
      }),
    ).rejects.toThrow(GenerationWorktreeError);

    baseRefSpy.mockRestore();
    turnSpy.mockRestore();
    await app.close();
  });

  it("maps a spawn-error outcome from the remote agent to GenerationSpawnError", async () => {
    const remoteHostClientModule = await import("../../src/services/remote-host-client.js");
    const { app, hostId } = await makeRemoteHost();

    const baseRefSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).git, "baseRef")
      .mockResolvedValue({ baseRef: "HEAD", sha: null });
    const turnSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).sessions, "runGenerationTurn")
      .mockResolvedValue({ outcome: "spawn-error", detail: "exit code 1: boom" });

    await expect(
      generateScaffoldContent({
        app,
        hostId,
        cwd: "/remote/path",
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
      }),
    ).rejects.toThrow(GenerationSpawnError);

    baseRefSpy.mockRestore();
    turnSpy.mockRestore();
    await app.close();
  });

  it("maps an unsupported-agent outcome from the remote agent to UnsupportedGenerationAgentError", async () => {
    const remoteHostClientModule = await import("../../src/services/remote-host-client.js");
    const { app, hostId } = await makeRemoteHost();

    const baseRefSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).git, "baseRef")
      .mockResolvedValue({ baseRef: "HEAD", sha: null });
    const turnSpy = vi
      .spyOn(remoteHostClientModule.getRemoteHostClient(app, hostId).sessions, "runGenerationTurn")
      .mockResolvedValue({ outcome: "unsupported-agent", detail: "nope" });

    await expect(
      generateScaffoldContent({
        app,
        hostId,
        cwd: "/remote/path",
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
      }),
    ).rejects.toThrow(UnsupportedGenerationAgentError);

    baseRefSpy.mockRestore();
    turnSpy.mockRestore();
    await app.close();
  });

  it("maps a genuinely unreachable remote host to GenerationSpawnError, not a raw network exception", async () => {
    // No mocking at all here — hostId's own baseUrl (http://127.0.0.1:1) is
    // unreachable by construction, so both resolveHostBaseRef (falls back to
    // "HEAD", never throws) and sessions.runGenerationTurn (genuinely fails)
    // exercise the real RemoteHostClient/viaRemote network-failure path.
    const { app, hostId } = await makeRemoteHost();

    await expect(
      generateScaffoldContent({
        app,
        hostId,
        cwd: "/remote/path",
        slug: "demo",
        agentCommand: "claude",
        seed: {},
        hasSkill: false,
        hasReviewer: false,
        hasScaffoldRegion: false,
      }),
    ).rejects.toThrow(GenerationSpawnError);

    await app.close();
  });
});

// The real `defaultSpawnGenerationTurn` (the one production actually uses)
// is deliberately NOT exercised against a real CLI binary here — this repo
// has no headless "capture stdout from a real agent" test pattern to reuse
// (see scaffold-generate.ts's own header), and invoking a real `claude`/
// `codex`/`opencode`/`agy` binary from the test suite would either no-op
// on a machine without it installed (ENOENT, not a meaningful assertion)
// or — worse, on a machine WITH it installed and authenticated — place a
// real, costly LLM call, exactly what the task brief says to avoid.
// `generateScaffoldContent`'s own `spawn` parameter (exercised throughout
// this file) is the seam that makes that unnecessary: production code
// swaps in `defaultSpawnGenerationTurn` for a real run, tests swap in a
// fake for a deterministic one.
describe("GenerationSpawnError", () => {
  it("carries the agent name and a detail message", () => {
    const err = new GenerationSpawnError("claude", "exit code 1: boom");
    expect(err.message).toContain("claude");
    expect(err.message).toContain("boom");
  });
});

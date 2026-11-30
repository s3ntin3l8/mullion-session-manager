import { describe, it, expect, beforeAll, afterAll, vi, type MockInstance } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { CODEX_REVIEWER_DELEGATION_CLAUSE } from "../../src/services/mullion-scaffold.js";
import { CANARY_FILE } from "../../src/services/scaffold-canary.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";
import type { SessionsClient } from "../../src/services/remote-host-sessions.js";
import { pairedAgentEnv } from "../helpers/agent-identity.js";
import { uniqueSessionsDir } from "../helpers/sessions-dir.js";

// Issue #895 — end-to-end proof that `/setup/preview` and `/setup/apply`
// actually work for a remote-hosted project, against two real buildApp()
// instances (same two-app harness as test/integration/multi-host.test.ts's
// own "multi-host dock-preview worktrees" describe block). Issue #1101 adds
// `/setup/generate` coverage to this same harness — its own 501 guard is
// gone now, and generateScaffoldContent's worktree-create/spawn/teardown
// lifecycle runs on the AGENT app via the new
// POST /internal/run-generation-turn route.
//
// Same "filesystem assertions alone can't prove the HTTP hop happened"
// caveat as multi-host.test.ts's dock-preview suite: both apps here share
// this process's own temp filesystem, so a file appearing under the agent's
// PROJECTS_ROOTS doesn't by itself prove routes/internal.ts's new
// /internal/read-files, /internal/write-files, /internal/git-file-diff,
// /internal/git-commit-wip, and /internal/run-generation-turn actually
// ran — this suite spies on RemoteHostClient.prototype's corresponding
// methods alongside the filesystem outcome, mirroring that suite's own
// established pattern.
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => {
    throw new Error("not used by this suite");
  }),
}));

// A well-formed generation-turn stdout (scaffold-generate.ts's own
// SKILL/REVIEWER/BRIEFING marker format) — returned by the `execFile` fake
// below in place of a real agent CLI/LLM call.
const GENERATE_STDOUT =
  `<<<MULLION_SKILL_START>>>\n---\nname: gendemo\n---\nReal invariant.\n<<<MULLION_SKILL_END>>>\n` +
  // Issue #943 — the description now carries CODEX_REVIEWER_DELEGATION_CLAUSE
  // verbatim, same as scaffold-generate.test.ts's own validOutput() fixture
  // and every real generation turn now must — parseGeneratedOutput rejects
  // a reviewer missing it.
  `<<<MULLION_REVIEWER_START>>>\n---\nname: gendemo-reviewer\ndescription: "Review changes. ${CODEX_REVIEWER_DELEGATION_CLAUSE}"\n---\nRead .claude/skills/gendemo/SKILL.md first.\n<<<MULLION_REVIEWER_END>>>\n` +
  `<<<MULLION_SCAFFOLD_REGION_START>>>\nThe skill lives at .claude/skills/gendemo/SKILL.md.\n<<<MULLION_SCAFFOLD_REGION_END>>>\n`;

// Extra stdout sections for one test (report/restructure output), appended
// to GENERATE_STDOUT by the `execFile` fake below.
let generateExtra = "";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((file: string, args: string[] = [], options?: unknown) => {
      // `git` is passed straight through to the real implementation — this
      // suite asserts on real git worktree/commit output, same carve-out as
      // multi-host.test.ts's own dock-preview describe block.
      if (file === "git") {
        return actual.spawn(file, args, options as ChildProcess.SpawnOptions);
      }
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      ee.stdout = new EventEmitter();
      setImmediate(() => ee.emit("close", 0));
      return ee;
    }),
    // Issue #1101 — scaffold-generate.ts's own defaultSpawnGenerationTurn
    // (called by the new /internal/run-generation-turn route on the AGENT
    // app) uses `execFile`, not `spawn` — untouched by the fake above, so
    // without this it would try to invoke a REAL `bwrap`/generation-agent
    // CLI binary, exactly the "no real, costly LLM call" hazard this
    // module's own test suite (scaffold-generate.test.ts) documents
    // avoiding. `bwrap` itself always fails here (simulating a host without
    // a usable bwrap) so isSandboxCapable() resolves false and
    // defaultSpawnGenerationTurn falls back to its plain, unsandboxed
    // execFile call — sandboxing itself is scaffold-generate.test.ts's own
    // job, not this integration suite's. Any OTHER bin (the generation
    // agent's own CLI, e.g. "claude") returns a well-formed generation-turn
    // stdout instead of ever actually running.
    execFile: vi.fn(
      (
        file: string,
        _args: string[],
        options: unknown,
        callback: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        if (file === "bwrap") {
          setImmediate(() => callback(new Error("bwrap not available (test double)"), "", ""));
          return;
        }
        // Issue #2535 — a real agent reads the canary file in its cwd and
        // echoes it on a last line; this fake does the same, so the canary
        // check runs for real on the agent side.
        const cwd = (options as { cwd: string }).cwd;
        const canary = fs.readFileSync(path.join(cwd, CANARY_FILE), "utf8").trim();
        const extra = generateExtra ? `${generateExtra}\n` : "";
        setImmediate(() =>
          callback(null, `${GENERATE_STDOUT}${extra}MULLION_CANARY: ${canary}\n`, ""),
        );
      },
    ),
  };
});

const { buildApp } = await import("../../src/app.js");

const AGENT_TOKEN = "integration-scaffold-setup-agent-token";

async function buildAndListen(env: Record<string, string>) {
  const withSessionsDir: Record<string, string> = {
    SESSIONS_DIR: path.join(
      os.tmpdir(),
      `multi-host-scaffold-setup-sessions-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
    ),
    ...env,
  };
  const prev: Record<string, string | undefined> = {};
  for (const key of Object.keys(withSessionsDir)) {
    prev[key] = process.env[key];
    process.env[key] = withSessionsDir[key];
  }
  const app = await buildApp();
  for (const key of Object.keys(withSessionsDir)) {
    if (prev[key] === undefined) delete process.env[key];
    else process.env[key] = prev[key];
  }
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a real bound address");
  }
  return { app, port: address.port };
}

describe("multi-host scaffold setup (issue #895)", () => {
  let agent: Awaited<ReturnType<typeof buildAndListen>>;
  let primary: Awaited<ReturnType<typeof buildAndListen>>;
  let hostId: string;
  let projectId: number;
  let repoRoot: string;
  let cwd: string;

  beforeAll(async () => {
    const { execFileSync } = await import("node:child_process");
    const { gitEnv } = await import("../../src/services/git-env.js");
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "multi-host-scaffold-setup-"));
    cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const run = (args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
    run(["init", "-b", "main"]);
    fs.writeFileSync(path.join(cwd, "README.md"), "# test repo\n");
    run(["add", "-A"]);
    run(["commit", "-m", "initial", "--no-verify"]);

    agent = await buildAndListen({
      MULLION_ROLE: "agent",
      ...pairedAgentEnv(uniqueSessionsDir("multi-host-scaffold-setup-agent")),
      PROJECTS_ROOTS: repoRoot,
    });
    primary = await buildAndListen({
      DATABASE_URL: `file:${path.join(os.tmpdir(), `multi-host-scaffold-setup-primary-${process.pid}-${crypto.randomBytes(4).toString("hex")}.db`)}`,
    });

    const hostRes = await seedHostResponse(primary.app, {
      name: "integration-scaffold-setup-agent",
      baseUrl: `http://127.0.0.1:${agent.port}`,
      token: AGENT_TOKEN,
    });
    hostId = hostRes.json().id;
    connectTestChannel(primary.app, agent.app, hostId);

    const projectRes = await primary.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "scaffold-setup-remote", cwd, hostId },
    });
    projectId = projectRes.json().id;
  });

  afterAll(async () => {
    await primary.app.close();
    await agent.app.close();
    fs.rmSync(repoRoot, { recursive: true, force: true });
  });

  it("/setup/preview succeeds for a remote-hosted project — reads/writes/diffs on the AGENT, not locally", async () => {
    const remoteHostClientModule = await import("../../src/services/remote-host-client.js");
    // The files facet is per client instance, and the client cache is keyed by
    // the (encapsulated) Fastify instance the route runs in — so the spies go
    // on whichever client the route actually gets.
    const realGetClient = remoteHostClientModule.getRemoteHostClient;
    const readFilesSpies: MockInstance[] = [];
    const writeFilesSpies: MockInstance[] = [];
    const getClientSpy = vi
      .spyOn(remoteHostClientModule, "getRemoteHostClient")
      .mockImplementation((app, id) => {
        const client = realGetClient(app, id);
        readFilesSpies.push(vi.spyOn(client.files, "readFiles"));
        writeFilesSpies.push(vi.spyOn(client.files, "writeFiles"));
        return client;
      });
    const called = (spies: MockInstance[]) => spies.some((spy) => spy.mock.calls.length > 0);
    const fileDiffSpy = vi.spyOn(
      remoteHostClientModule.RemoteHostClient.prototype,
      "resolveGitFileDiff",
    );

    const res = await primary.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.previewId).toBeTypeOf("string");
    expect(body.files).toEqual(expect.arrayContaining(["AGENTS.md", "CLAUDE.md"]));
    expect(body.diff).toContain("AGENTS.md");
    // Issue #1123 — the stamp is added inside computeScaffold itself (never
    // downstream, in writeScaffoldEntries or the route), which is exactly
    // what makes preview and apply "provably the same bytes" — see this
    // module's own header comment on that invariant. Asserted here at the
    // PREVIEW response's own diff, not just against a file on disk after
    // apply (that's the "/setup/apply" test below), so a regression that
    // moved the stamp downstream — breaking preview/apply parity — would
    // fail HERE first.
    const { scaffoldStampLine } = await import("../../src/services/mullion-scaffold.js");
    expect(body.diff).toContain(scaffoldStampLine("demo"));

    expect(called(readFilesSpies)).toBe(true);
    expect(called(writeFilesSpies)).toBe(true);
    expect(fileDiffSpy).toHaveBeenCalled();

    // The scratch worktree lives on the AGENT's own PROJECTS_ROOTS
    // (repoRoot) — since both apps in this test share one process's
    // filesystem, this alone doesn't prove the HTTP hop happened (see this
    // file's own header comment), but it does prove the write landed in the
    // right place: under the agent-scoped repoRoot, not anywhere else.
    const worktreePath = path.join(cwd, ".mullion-worktrees", "setup-demo");
    expect(fs.existsSync(path.join(worktreePath, "AGENTS.md"))).toBe(true);

    getClientSpy.mockRestore();
    for (const spy of [...readFilesSpies, ...writeFilesSpies]) spy.mockRestore();
    fileDiffSpy.mockRestore();
  });

  it("/setup/apply commits the scaffold on the AGENT and falls back to local-branch mode (no GitHub remote)", async () => {
    const remoteHostClientModule = await import("../../src/services/remote-host-client.js");
    const commitWipSpy = vi.spyOn(
      remoteHostClientModule.RemoteHostClient.prototype,
      "resolveCommitWipChanges",
    );

    const preview = await primary.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo2" },
    });
    expect(preview.statusCode).toBe(200);
    const previewId = preview.json().previewId as string;

    const apply = await primary.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/apply`,
      payload: { previewId },
    });
    expect(apply.statusCode).toBe(200);
    const applyBody = apply.json();
    // No GitHub remote configured on this test repo, so apply falls back to
    // "committed locally, push it yourself" rather than opening a PR.
    expect(applyBody.mode).toBe("local-branch");
    expect(commitWipSpy).toHaveBeenCalled();

    const worktreePath = path.join(cwd, ".mullion-worktrees", "setup-demo2");
    const { execFileSync } = await import("node:child_process");
    const { gitEnv } = await import("../../src/services/git-env.js");
    const log = execFileSync("git", ["-C", worktreePath, "log", "--oneline", "-1"], {
      stdio: "pipe",
      env: gitEnv(),
    }).toString();
    expect(log).toContain("chore: scaffold Mullion integration (demo2)");

    // Issue #1123 — the committed skill file on the AGENT's own filesystem
    // carries the stamp preview already computed (see the "/setup/preview"
    // test above's own assertion on `body.diff`), proving it round-trips
    // through commit unchanged, not just through the in-memory preview
    // response.
    const { scaffoldSkillPath, scaffoldStampLine } =
      await import("../../src/services/mullion-scaffold.js");
    const committedSkill = fs.readFileSync(
      path.join(worktreePath, scaffoldSkillPath("demo2")),
      "utf8",
    );
    expect(committedSkill).toContain(scaffoldStampLine("demo2"));

    commitWipSpy.mockRestore();
  });

  // Issue #1101 — /setup/generate's own 501 guard is gone; this is the
  // end-to-end proof it now genuinely works for a remote-hosted project,
  // reaching the AGENT app's own POST /internal/run-generation-turn (via
  // RemoteHostClient.sessions.runGenerationTurn), which runs the
  // create-worktree/spawn/teardown lifecycle on the AGENT's own filesystem
  // — never on the primary's.
  it("/setup/generate succeeds for a remote-hosted project — the generation turn runs on the AGENT, not locally", async () => {
    const remoteHostClientModule = await import("../../src/services/remote-host-client.js");
    // The sessions facet is per client instance, and the client cache is keyed
    // by the (encapsulated) Fastify instance the route runs in — so the spies
    // go on whichever client the route actually gets.
    const realGetClient = remoteHostClientModule.getRemoteHostClient;
    const turnSpies: MockInstance<SessionsClient["runGenerationTurn"]>[] = [];
    const getClientSpy = vi
      .spyOn(remoteHostClientModule, "getRemoteHostClient")
      .mockImplementation((app, id) => {
        const client = realGetClient(app, id);
        if (!vi.isMockFunction(client.sessions.runGenerationTurn)) {
          turnSpies.push(vi.spyOn(client.sessions, "runGenerationTurn"));
        }
        return client;
      });

    const res = await primary.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "gendemo" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.previewId).toBeTypeOf("string");
    // Issue #2554 — the current agent ran the read canary and says so.
    expect(body.canary).toBe(true);
    expect(body.files).toEqual(
      expect.arrayContaining([
        "AGENTS.md",
        ".claude/skills/gendemo/SKILL.md",
        ".claude/agents/gendemo-reviewer.md",
      ]),
    );

    const turnCalls = turnSpies.flatMap((spy) => spy.mock.calls);
    expect(turnCalls.length).toBeGreaterThan(0);
    // Every argument came from THIS project's own real cwd/resolved baseRef
    // — never a hardcoded/local stand-in.
    const [turnCwd, turnSlug] = turnCalls[0];
    expect(turnCwd).toBe(cwd);
    expect(turnSlug).toBe("gendemo");

    // The generated content actually landed in the scratch preview
    // worktree, sourced from the (faked) agent turn's stdout, not the
    // static placeholder computeScaffold falls back to without it.
    const worktreePath = path.join(cwd, ".mullion-worktrees", "setup-gendemo");
    const skill = fs.readFileSync(
      path.join(worktreePath, ".claude", "skills", "gendemo", "SKILL.md"),
      "utf8",
    );
    expect(skill).toContain("Real invariant.");

    getClientSpy.mockRestore();
    for (const spy of turnSpies) spy.mockRestore();
  });

  // Issue #2535 — report and restructure through /internal/run-generation-turn:
  // the conflicts section has to survive the wire, and the agent-side canary
  // check (the fake echoes the canary file it finds in its cwd) has to pass.
  const CONFLICT_LINE = JSON.stringify({
    file: "CONTRIBUTING.md",
    excerpt: "ping the review bot",
    kind: "contradicts",
    note: "Asks for a path the conventions forbid.",
  });
  const CONFLICTS_SECTION = `<<<MULLION_CONFLICTS_START>>>\n${CONFLICT_LINE}\n<<<MULLION_CONFLICTS_END>>>\n`;

  it.each([
    ["report", CONFLICTS_SECTION],
    [
      "restructure",
      `<<<MULLION_AGENTS_MD_START>>>\n# Remote repo\n\n<<<MULLION_REGION>>>\n\nOnly what an agent cannot derive.\n<<<MULLION_AGENTS_MD_END>>>\n${CONFLICTS_SECTION}`,
    ],
  ])(
    "/setup/generate in %s mode returns the conflicts from the remote turn",
    async (mode, extra) => {
      generateExtra = extra;
      try {
        const res = await primary.app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/setup/generate`,
          payload: { slug: "gendemo", existingInstructions: mode },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().conflicts).toEqual([JSON.parse(CONFLICT_LINE)]);
      } finally {
        generateExtra = "";
      }
    },
  );
});

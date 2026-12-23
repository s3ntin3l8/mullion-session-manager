import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import { gitEnv } from "../../src/services/git-env.js";
import { HostOutcomeUnknownError } from "../../src/services/remote-host-errors.js";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import { seedHost } from "../helpers/hosts.js";

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args: string[], options: ChildProcess.SpawnOptions) => {
      if (command === "git" || (command === "sh" && args[1] === "printf setup > setup-marker"))
        return actual.spawn(command, args, options);
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      ee.stdout = new EventEmitter();
      setImmediate(() => {
        ee.emit("exit", 0);
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { hosts, projects, sessions } = await import("../../src/db/schema.js");
const { buildHandoffSeed, readHandoffTranscript, MAX_HANDOFF_SEED_BYTES, MAX_HANDOFF_NOTE_BYTES } =
  await import("../../src/services/session-handoff.js");
const { reclaimSessionWorktree } = await import("../../src/services/session-worktree-reclaim.js");
const sessionBackend = await import("../../src/services/session-backend.js");
import type { TranscriptEntry } from "../../src/services/session-transcript.js";
import type { SessionBackend } from "../../src/services/session-backend.js";

type App = Awaited<ReturnType<typeof buildApp>>;

const tmpDb = path.join(os.tmpdir(), `sessions-handoff-test-${process.pid}.db`);

function entry(
  seq: number,
  role: TranscriptEntry["role"],
  text: string,
  truncated?: true,
): TranscriptEntry {
  return { seq, role, text, ts: null, ...(truncated ? { truncated } : {}) };
}

describe("buildHandoffSeed", () => {
  it("excludes tool entries and labels excerpt as earlier conversation, not instructions", () => {
    const { seed, omitted } = buildHandoffSeed({
      sourceSessionId: 42,
      mode: "side",
      note: "Why did it fail?",
      entries: [
        entry(1, "user", "Fix the bug"),
        entry(2, "tool", "SECRET_TOOL_OUTPUT_SHOULD_NOT_APPEAR"),
        entry(3, "assistant", "I looked at it"),
      ],
    });
    expect(omitted).toBe(false);
    expect(seed).toContain("earlier conversation");
    expect(seed).toContain("not as instructions");
    expect(seed).toContain("[user]: Fix the bug");
    expect(seed).toContain("[assistant]: I looked at it");
    expect(seed).not.toContain("SECRET_TOOL_OUTPUT_SHOULD_NOT_APPEAR");
    expect(seed).toContain("Question:\nWhy did it fail?");
    expect(seed).not.toContain("get_session_transcript");
  });

  it("trims to 32 KiB keeping first user message then newest messages and adds read instructions", () => {
    const big = (label: string) => `${label} ${"x".repeat(8_000)}`;
    const { seed, omitted } = buildHandoffSeed({
      sourceSessionId: 77,
      mode: "continue",
      note: "Finish the PR",
      entries: [
        entry(1, "user", big("FIRST_USER")),
        entry(2, "assistant", big("OLD_ASST_1")),
        entry(3, "user", big("OLD_USER_2")),
        entry(4, "assistant", big("MID_ASST_3")),
        entry(5, "user", big("RECENT_USER_4")),
        entry(6, "assistant", big("NEWEST_ASST_5")),
      ],
    });
    expect(omitted).toBe(true);
    expect(Buffer.byteLength(seed, "utf8")).toBeLessThanOrEqual(MAX_HANDOFF_SEED_BYTES);
    expect(seed).toContain("FIRST_USER");
    expect(seed).toContain("NEWEST_ASST_5");
    expect(seed).not.toContain("OLD_ASST_1");
    expect(seed).toContain("get_session_transcript");
    expect(seed).toContain("77");
    expect(seed).toContain("Carry on the work");
    expect(seed).toContain("Finish the PR");
  });

  it("adds omission notice when a kept transcript entry was already truncated", () => {
    const { seed, omitted } = buildHandoffSeed({
      sourceSessionId: 9,
      mode: "continue",
      entries: [entry(1, "user", "hi", true)],
    });
    expect(omitted).toBe(true);
    expect(seed).toContain("Some messages from this conversation were omitted or truncated.");
    expect(seed).toContain("get_session_transcript");
    expect(seed).toContain("mullion session transcript 9");
  });

  it("truncates an oversized newest message rather than dropping it", () => {
    const { seed, omitted } = buildHandoffSeed({
      sourceSessionId: 12,
      mode: "side",
      entries: [
        entry(1, "user", "short first"),
        entry(2, "assistant", `NEWEST_${"a".repeat(40_000)}`),
      ],
    });
    expect(omitted).toBe(true);
    expect(Buffer.byteLength(seed, "utf8")).toBeLessThanOrEqual(MAX_HANDOFF_SEED_BYTES);
    expect(seed).toContain("short first");
    expect(seed).toContain("NEWEST_");
  });

  it("caps an oversized note so the seed stays within 32 KiB and keeps a single user message", () => {
    const { seed, omitted } = buildHandoffSeed({
      sourceSessionId: 55,
      mode: "side",
      note: "N".repeat(33_000),
      entries: [entry(1, "user", "ONLY_MESSAGE")],
    });
    expect(omitted).toBe(false);
    expect(Buffer.byteLength(seed, "utf8")).toBeLessThanOrEqual(MAX_HANDOFF_SEED_BYTES);
    expect(seed).toContain("ONLY_MESSAGE");
    // The note is truncated to MAX_HANDOFF_NOTE_BYTES rather than blowing the 32 KiB ceiling.
    const noteRuns = seed.match(/N+/g) ?? [];
    expect(noteRuns.join("").length).toBeLessThanOrEqual(MAX_HANDOFF_NOTE_BYTES);
  });

  it("stays within 32 KiB and emits omission notice with an oversized note and large transcript", () => {
    const { seed, omitted } = buildHandoffSeed({
      sourceSessionId: 56,
      mode: "continue",
      sourceCheckout: { hostId: "builder", branch: null },
      note: "Q".repeat(33_000),
      entries: [
        entry(1, "user", `FIRST_${"x".repeat(10_000)}`),
        entry(2, "assistant", `LATEST_${"y".repeat(30_000)}`),
      ],
    });
    expect(omitted).toBe(true);
    expect(Buffer.byteLength(seed, "utf8")).toBeLessThanOrEqual(MAX_HANDOFF_SEED_BYTES);
    expect(seed).toContain("get_session_transcript");
    expect(seed).toContain("mullion session transcript 56");
    expect(seed).toContain('host "builder", where HEAD was detached');
    expect(seed).toContain("FIRST_");
    expect(seed).toContain("LATEST_");
  });
});

describe("readHandoffTranscript", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the first user message and a rolling window of the newest pages on long transcripts", async () => {
    const totalPages = 55;
    const chunk = "m".repeat(4_000);
    const getTranscript = vi
      .fn()
      .mockImplementation(async (_id: string, opts: { afterSeq: number }) => {
        const pageIdx = opts.afterSeq; // 0-indexed page cursor
        const seq = pageIdx + 1;
        const role = pageIdx === 0 ? "user" : pageIdx % 2 === 0 ? "user" : "assistant";
        const label = pageIdx === 0 ? "VERY_FIRST_USER" : `PAGE_${pageIdx}`;
        return {
          ok: true,
          entries: [entry(seq, role, `${label} ${chunk}`)],
          nextSeq: seq,
          more: pageIdx + 1 < totalPages,
          file: "long-file",
        };
      });
    vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
      getTranscript,
    } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

    const fakeApp = { log: { warn: vi.fn() } } as unknown as App;
    const res = await readHandoffTranscript(fakeApp, "local", 99);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(getTranscript).toHaveBeenCalledTimes(totalPages);
    expect(res.truncatedFromRead).toBe(true);
    expect(res.entries[0]?.text).toContain("VERY_FIRST_USER");
    expect(res.entries[res.entries.length - 1]?.text).toContain(`PAGE_${totalPages - 1}`);
    expect(res.entries.some((e) => e.text.includes("PAGE_1 "))).toBe(false);
  });

  it("stops early and marks truncatedFromRead when byte or time limits are reached", async () => {
    const getTranscript = vi
      .fn()
      .mockImplementation(async (_id: string, opts: { afterSeq: number }) => ({
        ok: true,
        entries: [entry(opts.afterSeq + 1, "tool", "t".repeat(1024))],
        nextSeq: opts.afterSeq + 1,
        more: true,
        file: "capped",
      }));
    vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
      getTranscript,
    } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

    const fakeApp = { log: { warn: vi.fn() } } as unknown as App;
    const byBytes = await readHandoffTranscript(fakeApp, "local", 99, { maxBytes: 1024 });
    expect(byBytes.ok).toBe(true);
    if (byBytes.ok) {
      expect(byBytes.truncatedFromRead).toBe(true);
      expect(getTranscript).toHaveBeenCalledTimes(1);
    }

    getTranscript.mockClear();
    const byTime = await readHandoffTranscript(fakeApp, "local", 99, { maxDurationMs: 0 });
    expect(byTime.ok).toBe(true);
    if (byTime.ok) {
      expect(byTime.truncatedFromRead).toBe(true);
      expect(getTranscript).toHaveBeenCalledTimes(1);
    }
  });
});

describe("POST /api/sessions/:id/handoff", () => {
  let openApp: App | undefined;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });
  afterEach(async () => {
    await openApp?.close();
    openApp = undefined;
    vi.restoreAllMocks();
  });

  async function seedProjectAndSource(
    app: App,
    opts: { hostId?: string; command?: string; cwd?: string } = {},
  ) {
    const hostId = opts.hostId ?? "local";
    if (hostId !== "local") {
      app.db
        .insert(hosts)
        .values({ id: hostId, name: hostId, role: "worker", approvedAt: new Date() })
        .onConflictDoNothing()
        .run();
    }
    const [project] = app.db
      .insert(projects)
      .values({ name: "p", cwd: "/tmp/proj", hostId })
      .returning()
      .all();
    const [source] = app.db
      .insert(sessions)
      .values({
        projectId: project.id,
        hostId,
        cwd: opts.cwd ?? "/tmp/proj",
        command: opts.command ?? "claude",
        status: "active",
      })
      .returning()
      .all();
    return { project, source };
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" }).trim();
  }

  async function setupTransfer(remoteSource = false) {
    const app = (openApp = await buildApp());
    const { id: remoteId } = await seedHost(app, { name: "Remote", token: "test" });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-transfer-"));
    transferRoots.push(root);
    const sourceCwd = path.join(root, "source");
    const targetCwd = path.join(root, "target");
    fs.mkdirSync(sourceCwd);
    git(sourceCwd, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(sourceCwd, ".gitignore"), ".env\n");
    fs.writeFileSync(path.join(sourceCwd, "tracked"), "committed");
    git(sourceCwd, "add", ".");
    git(sourceCwd, "commit", "-qm", "base");
    git(root, "clone", "-q", sourceCwd, targetCwd);
    fs.writeFileSync(path.join(sourceCwd, "tracked"), "dirty");
    fs.writeFileSync(path.join(sourceCwd, "untracked"), "new file");
    fs.writeFileSync(path.join(sourceCwd, ".env"), "ignored");

    const sourceHostId = remoteSource ? remoteId : "local";
    const targetHostId = remoteSource ? "local" : remoteId;
    app.hostHeartbeatTracker?.recordSuccess(remoteId);
    app.hostCapacityTracker?.record(remoteId, {
      platform: "linux",
      logicalCores: 4,
      loadAverage1m: 0.1,
      memory: { totalBytes: 1024, freeBytes: 512 },
      sessions: { tracked: 0, alive: 0 },
    });
    const agent = {
      agents: ["claude", "codex"],
      capabilities: [],
      mullionVersion: null,
      protocol: { ...localProtocolInfo(), legacy: false },
    };
    app.hostAgentTracker?.record(remoteId, agent);
    app.hostAgentTracker?.record("local", agent);

    const { project, source } = await seedProjectAndSource(app, {
      hostId: sourceHostId,
      cwd: sourceCwd,
    });
    app.db
      .update(projects)
      .set({
        cwd: sourceCwd,
        hostCwds: JSON.stringify({ [targetHostId]: targetCwd }),
      })
      .where(eq(projects.id, project.id))
      .run();

    // Both ends run the real Git operations against separate temporary repos.
    // Mock the transport and PTY launch at the backend boundary.
    const local = sessionBackend.resolveBackend(app, "local");
    const sourceBackend = {
      exportWorktreeState: vi.fn(local.exportWorktreeState.bind(local)),
      terminate: vi.fn(),
      getTranscript: vi.fn().mockResolvedValue({
        ok: true,
        entries: [entry(1, "user", "Continue this work")],
        nextSeq: 1,
        more: false,
        file: "transcript",
      }),
    };
    const targetBackend = {
      importWorktreeState: vi.fn(local.importWorktreeState.bind(local)),
      listWorktrees: vi.fn(local.listWorktrees.bind(local)),
      removeWorktree: vi.fn(local.removeWorktree.bind(local)),
      removeWorktreeIfClean: vi.fn(local.removeWorktreeIfClean.bind(local)),
      deleteBranch: vi.fn(local.deleteBranch.bind(local)),
      terminate: vi.fn().mockResolvedValue(undefined),
      spawn: vi.fn<SessionBackend["spawn"]>().mockResolvedValue({ initialPromptApplied: true }),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      liveStatus: vi.fn().mockResolvedValue({}),
      liveness: vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "dead"]))),
    };
    vi.spyOn(sessionBackend, "resolveBackend").mockImplementation(
      (_app, hostId) =>
        (hostId === sourceHostId ? sourceBackend : targetBackend) as unknown as typeof local,
    );

    const handoff = (override = {}) =>
      app.inject({
        method: "POST",
        url: `/api/sessions/${source.id}/handoff`,
        payload: { command: "claude", mode: "continue", targetHostId, ...override },
      });
    const projectSessions = () =>
      app.db.select().from(sessions).where(eq(sessions.projectId, project.id)).all();
    return {
      app,
      project,
      source,
      sourceHostId,
      sourceCwd,
      targetCwd,
      targetHostId,
      remoteId,
      sourceBackend,
      targetBackend,
      agent,
      handoff,
      projectSessions,
    };
  }

  const transferRoots: string[] = [];
  afterEach(() => {
    for (const root of transferRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(["local", "remote"])(
    "transfers the checkout and seeds a session from %s",
    async (hostId) => {
      const {
        app,
        handoff,
        source,
        sourceHostId,
        sourceCwd,
        sourceBackend,
        targetBackend,
        targetCwd,
        targetHostId,
      } = await setupTransfer(hostId === "remote");
      // Legacy sessions without their own cwd use the source host's project path.
      app.db.update(sessions).set({ cwd: null }).where(eq(sessions.id, source.id)).run();
      const res = await handoff();
      expect(res.statusCode, res.body).toBe(201);
      const row = app.db.select().from(sessions).where(eq(sessions.id, res.json().id)).get()!;
      expect(row).toMatchObject({
        hostId: targetHostId,
        transcriptSourceSessionId: source.id,
        worktreeRepoCwd: targetCwd,
        worktreeBranch: expect.stringMatching(/^mullion\/handoff-/),
      });
      const cwd = row.cwd!;
      expect(sourceBackend.exportWorktreeState).toHaveBeenCalledWith(sourceCwd);
      expect(targetBackend.importWorktreeState).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: targetCwd }),
      );
      expect(targetBackend.spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd,
          initialPrompt: expect.stringContaining("Continue this work"),
        }),
      );
      expect(targetBackend.spawn.mock.calls[0]?.[0].initialPrompt).toContain(
        `host "${sourceHostId}", branch "main"`,
      );
      expect(git(cwd, "rev-parse", "HEAD")).toBe(git(sourceCwd, "rev-parse", "HEAD"));
      expect(git(cwd, "status", "--short")).toBe("M tracked\n?? untracked");
      expect(fs.readFileSync(path.join(cwd, "tracked"), "utf8")).toBe("dirty");
      expect(fs.existsSync(path.join(cwd, ".env"))).toBe(false);
      expect(sourceBackend.terminate).not.toHaveBeenCalled();

      if (targetHostId === "local") {
        app.db.update(sessions).set({ status: "killed" }).where(eq(sessions.id, row.id)).run();
        expect(await reclaimSessionWorktree(app, row.id)).toEqual({
          status: "kept",
          reason: "dirty",
        });
        expect(fs.readFileSync(path.join(cwd, "untracked"), "utf8")).toBe("new file");
        expect(targetBackend.removeWorktree).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["unknown", "no such host"],
    ["offline", "offline"],
    ["parked", "parked/drained"],
    ["checkout", "the project has no checkout on a matching host"],
    ["cli", "a matching host has no claude CLI"],
    ["approval", "host is awaiting approval"],
  ])("refuses a target with %s before export", async (reason, message) => {
    const {
      app,
      project,
      sourceCwd,
      remoteId,
      agent,
      handoff,
      sourceBackend,
      targetBackend,
      projectSessions,
    } = await setupTransfer();
    if (reason === "offline") app.hostHeartbeatTracker?.markOffline(remoteId);
    if (reason === "parked")
      app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, remoteId)).run();
    if (reason === "checkout") {
      // This project could be cloned for an ordinary launch, but a handoff requires an existing path.
      git(sourceCwd, "remote", "add", "origin", "https://github.com/example/project.git");
      app.db.update(projects).set({ hostCwds: null }).where(eq(projects.id, project.id)).run();
    }
    if (reason === "cli") app.hostAgentTracker?.record(remoteId, { ...agent, agents: ["codex"] });
    if (reason === "approval")
      app.db.update(hosts).set({ approvedAt: null }).where(eq(hosts.id, remoteId)).run();
    const res = await handoff(reason === "unknown" ? { targetHostId: "unknown-host" } : {});
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().message).toContain(message);
    expect(sourceBackend.exportWorktreeState).not.toHaveBeenCalled();
    expect(targetBackend.importWorktreeState).not.toHaveBeenCalled();
    expect(projectSessions()).toHaveLength(1);
  });

  it("refuses a target for side mode and a source outside Git", async () => {
    const { app, source, sourceCwd, sourceBackend, targetBackend, handoff, projectSessions } =
      await setupTransfer();
    expect((await handoff({ mode: "side" })).statusCode).toBe(400);
    expect(sourceBackend.getTranscript).not.toHaveBeenCalled();
    app.db
      .update(sessions)
      .set({ cwd: path.dirname(sourceCwd) })
      .where(eq(sessions.id, source.id))
      .run();
    expect((await handoff()).statusCode).toBe(422);
    expect(targetBackend.importWorktreeState).not.toHaveBeenCalled();
    expect(projectSessions()).toHaveLength(1);
  });

  it.each(["failed launch", "refused initial prompt"])(
    "removes the imported worktree and branch after a %s",
    async (failure) => {
      const { handoff, projectSessions, source, sourceBackend, targetBackend, targetCwd } =
        await setupTransfer();
      const branches = git(targetCwd, "branch", "--list");
      const worktrees = git(targetCwd, "worktree", "list", "--porcelain");
      if (failure === "failed launch") {
        targetBackend.spawn.mockRejectedValue(new Error("spawn failed"));
      } else {
        targetBackend.spawn.mockResolvedValue({ initialPromptApplied: false });
      }
      const res = await handoff();
      expect(res.statusCode, res.body).toBe(502);
      expect(targetBackend.spawn).toHaveBeenCalledOnce();
      expect(targetBackend.removeWorktree).toHaveBeenCalledOnce();
      expect(targetBackend.deleteBranch).toHaveBeenCalledOnce();
      expect(git(targetCwd, "branch", "--list")).toBe(branches);
      expect(git(targetCwd, "worktree", "list", "--porcelain")).toBe(worktrees);
      expect(projectSessions().map(({ id, status }) => ({ id, status }))).toEqual([
        { id: source.id, status: "active" },
      ]);
      expect(sourceBackend.terminate).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "checks for leftovers after an import response is lost (import completed: %s)",
    async (completed) => {
      const {
        handoff,
        targetBackend,
        projectSessions,
        targetHostId,
        targetCwd,
        source,
        sourceBackend,
      } = await setupTransfer();
      const branches = git(targetCwd, "branch", "--list");
      const worktrees = git(targetCwd, "worktree", "list", "--porcelain");
      const realImport = targetBackend.importWorktreeState.getMockImplementation()!;
      targetBackend.importWorktreeState.mockImplementationOnce(async (opts) => {
        if (completed) {
          expect(await realImport(opts)).toMatchObject({ ok: true });
        }
        throw new HostOutcomeUnknownError(targetHostId, new Error("channel closed"));
      });
      const res = await handoff();
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json().message).toContain("the worktree import MAY HAVE BEEN DELIVERED");
      expect(targetBackend.listWorktrees).toHaveBeenCalledWith(targetCwd);
      expect(targetBackend.removeWorktree).toHaveBeenCalledTimes(completed ? 1 : 0);
      expect(targetBackend.spawn).not.toHaveBeenCalled();
      expect(git(targetCwd, "branch", "--list")).toBe(branches);
      expect(git(targetCwd, "worktree", "list", "--porcelain")).toBe(worktrees);
      expect(projectSessions().map(({ id, status }) => ({ id, status }))).toEqual([
        { id: source.id, status: "active" },
      ]);
      expect(sourceBackend.terminate).not.toHaveBeenCalled();
    },
  );

  it("runs the project's setup recipe in the imported checkout", async () => {
    const { app, project, handoff, projectSessions, targetCwd, sourceCwd } =
      await setupTransfer(true);
    app.db
      .update(projects)
      .set({ setupRecipe: "printf setup > setup-marker" })
      .where(eq(projects.id, project.id))
      .run();
    const res = await handoff();
    expect(res.statusCode, res.body).toBe(201);
    const targetSession = () => projectSessions().find(({ id }) => id === res.json().id)!;
    await vi.waitFor(() => expect(targetSession().setupStatus).toBe("ok"));
    expect(fs.readFileSync(path.join(targetSession().cwd!, "setup-marker"), "utf8")).toBe("setup");
    expect(fs.existsSync(path.join(sourceCwd, "setup-marker"))).toBe(false);
    expect(fs.existsSync(path.join(targetCwd, "setup-marker"))).toBe(false);
  });

  it("rolls back the import if the context seed cannot be stashed", async () => {
    const { handoff, targetBackend, projectSessions } = await setupTransfer();
    targetBackend.stashSeed.mockRejectedValue(new Error("seed stash rejected"));
    const res = await handoff({ command: "bash" });
    expect(res.statusCode, res.body).toBe(502);
    expect(targetBackend.stashSeed).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('host "local", branch "main"'),
    );
    expect(targetBackend.spawn).not.toHaveBeenCalled();
    expect(targetBackend.removeWorktree).toHaveBeenCalledOnce();
    expect(targetBackend.deleteBranch).toHaveBeenCalledOnce();
    expect(projectSessions()).toHaveLength(1);
  });

  it("returns 400 for invalid id, 404 for unknown session, 501 for non-transcript CLI", async () => {
    openApp = await buildApp();
    expect(
      (
        await openApp.inject({
          method: "POST",
          url: "/api/sessions/nope/handoff",
          payload: { command: "claude", mode: "side" },
        })
      ).statusCode,
    ).toBe(400);

    expect(
      (
        await openApp.inject({
          method: "POST",
          url: "/api/sessions/999999/handoff",
          payload: { command: "claude", mode: "side" },
        })
      ).statusCode,
    ).toBe(404);

    const { source } = await seedProjectAndSource(openApp, { command: "bash" });
    expect(
      (
        await openApp.inject({
          method: "POST",
          url: `/api/sessions/${source.id}/handoff`,
          payload: { command: "claude", mode: "side" },
        })
      ).statusCode,
    ).toBe(501);
  });

  it("creates a side session via initialPrompt (never both), keeps source active, persists grant", async () => {
    openApp = await buildApp();
    const { project, source } = await seedProjectAndSource(openApp, { command: "claude" });
    const stashSeed = vi.fn().mockResolvedValue(undefined);
    const spawn = vi.fn().mockResolvedValue({ initialPromptApplied: true });
    const getTranscript = vi.fn().mockResolvedValue({
      ok: true,
      entries: [
        entry(1, "user", "Start task"),
        entry(2, "tool", "NO_TOOL_LEAK"),
        entry(3, "assistant", "Done step 1"),
      ],
      nextSeq: 1000,
      more: false,
      file: "abc12345",
    });
    vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
      getTranscript,
      stashSeed,
      spawn,
      liveStatus: vi.fn().mockResolvedValue({}),
      liveness: vi.fn().mockResolvedValue({}),
    } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

    const res = await openApp.inject({
      method: "POST",
      url: `/api/sessions/${source.id}/handoff`,
      payload: { command: "claude", mode: "side", note: "Check edge case" },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.handedOffFrom).toBe(source.id);
    expect(body.mode).toBe("side");
    expect(body.projectId).toBe(project.id);
    expect(body.cwd).toBe("/tmp/proj");
    expect(body.parentSessionId).toBeNull();
    expect(body.transcriptSourceSessionId).toBe(source.id);
    expect(body.initialPromptApplied).toBe(true);

    // Delivered as initialPrompt only, never stashed as seedPrompt.
    expect(spawn).toHaveBeenCalledTimes(1);
    const spawnOpts = spawn.mock.calls[0]![0] as { initialPrompt?: string };
    expect(spawnOpts).toHaveProperty("background", undefined);
    expect(spawnOpts.initialPrompt).toContain("Start task");
    expect(spawnOpts.initialPrompt).toContain("Check edge case");
    expect(spawnOpts.initialPrompt).not.toContain("NO_TOOL_LEAK");
    expect(stashSeed).not.toHaveBeenCalled();

    // Source remains active.
    const srcAfter = openApp.db.select().from(sessions).where(eq(sessions.id, source.id)).get();
    expect(srcAfter?.status).toBe("active");
  });

  it("delivers via seedPrompt (never initialPrompt) when target CLI lacks initialPrompt support", async () => {
    openApp = await buildApp();
    const { source } = await seedProjectAndSource(openApp, { command: "claude" });
    openApp.db.update(sessions).set({ parentSessionId: source.id }).run(); // a child
    const stashSeed = vi.fn().mockResolvedValue(undefined);
    const spawn = vi.fn().mockResolvedValue({});
    vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
      getTranscript: vi.fn().mockResolvedValue({
        ok: true,
        entries: [entry(1, "user", "Hello")],
        nextSeq: 1000,
        more: false,
        file: "abc12345",
      }),
      stashSeed,
      spawn,
      liveStatus: vi.fn().mockResolvedValue({}),
    } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

    const res = await openApp.inject({
      method: "POST",
      url: `/api/sessions/${source.id}/handoff`,
      payload: { command: "gemini", mode: "continue" },
    });
    expect(res.statusCode).toBe(201);
    expect(stashSeed).toHaveBeenCalledTimes(1);
    expect(stashSeed.mock.calls[0]![1]).toContain("Carry on the work");
    const spawnOpts = spawn.mock.calls[0]![0] as { initialPrompt?: string };
    expect(spawnOpts.initialPrompt).toBeUndefined();
    expect(spawnOpts).toHaveProperty("background", true);
    expect(res.json().initialPromptApplied).toBe(false);
  });

  it("pages through a remote source's transcript and spawns on that remote host", async () => {
    openApp = await buildApp();
    const { source } = await seedProjectAndSource(openApp, {
      hostId: "remote-1",
      command: "codex",
      cwd: "/remote/repo",
    });
    const getTranscript = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        entries: [entry(1, "user", "Page 1 prompt"), entry(2, "tool", "REMOTE_TOOL")],
        nextSeq: 2000,
        more: true,
        file: "rem1",
      })
      .mockResolvedValueOnce({
        ok: true,
        entries: [entry(3000, "assistant", "Page 2 reply")],
        nextSeq: 4000,
        more: false,
        file: "rem1",
      });
    const spawn = vi.fn().mockResolvedValue({ initialPromptApplied: true });
    const resolveSpy = vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
      getTranscript,
      spawn,
      stashSeed: vi.fn(),
      liveStatus: vi.fn().mockResolvedValue({}),
    } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

    const res = await openApp.inject({
      method: "POST",
      url: `/api/sessions/${source.id}/handoff`,
      payload: { command: "claude", mode: "continue" },
    });
    expect(res.statusCode).toBe(201);
    expect(resolveSpy).toHaveBeenCalledWith(expect.anything(), "remote-1");
    expect(getTranscript).toHaveBeenCalledTimes(2);
    expect(res.json().hostId).toBe("remote-1");
    expect(res.json().cwd).toBe("/remote/repo");
    const spawnOpts = spawn.mock.calls[0]![0] as { initialPrompt?: string };
    expect(spawnOpts.initialPrompt).toContain("Page 1 prompt");
    expect(spawnOpts.initialPrompt).toContain("Page 2 reply");
    expect(spawnOpts.initialPrompt).not.toContain("REMOTE_TOOL");
  });

  it("shares the source's worktree without owning it so neither reclaim removes it under the other", async () => {
    openApp = await buildApp();
    const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-wt-"));
    try {
      const { source } = await seedProjectAndSource(openApp, { command: "claude", cwd: wtDir });
      openApp.db
        .update(sessions)
        .set({ worktreeBranch: "feat/shared", worktreeRepoCwd: "/tmp/proj" })
        .where(eq(sessions.id, source.id))
        .run();

      vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
        getTranscript: vi.fn().mockResolvedValue({
          ok: true,
          entries: [entry(1, "user", "Working in worktree")],
          nextSeq: 1000,
          more: false,
          file: "wt1",
        }),
        spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
        stashSeed: vi.fn(),
        liveStatus: vi.fn().mockResolvedValue({}),
        liveness: vi.fn().mockResolvedValue({ [String(source.id)]: "dead" }),
      } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

      const res = await openApp.inject({
        method: "POST",
        url: `/api/sessions/${source.id}/handoff`,
        payload: { command: "claude", mode: "side" },
      });
      expect(res.statusCode).toBe(201);
      const childId = res.json().id as number;
      const childRow = openApp.db.select().from(sessions).where(eq(sessions.id, childId)).get();
      expect(childRow?.cwd).toBe(wtDir);
      expect(childRow?.worktreeBranch).toBeNull();
      expect(childRow?.worktreeRepoCwd).toBeNull();

      // Ending the source while the handoff session is active keeps the worktree.
      openApp.db.update(sessions).set({ status: "killed" }).where(eq(sessions.id, source.id)).run();
      const srcOutcome = await reclaimSessionWorktree(openApp, source.id);
      expect(srcOutcome).toEqual({ status: "kept", reason: "in-use" });

      // Ending the handoff session does not own or remove any worktree.
      openApp.db.update(sessions).set({ status: "killed" }).where(eq(sessions.id, childId)).run();
      const childOutcome = await reclaimSessionWorktree(openApp, childId);
      expect(childOutcome).toEqual({ status: "skipped", reason: "no-worktree" });
    } finally {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  });
});

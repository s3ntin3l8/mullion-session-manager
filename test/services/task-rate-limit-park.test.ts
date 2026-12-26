import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import { handshake, openSession } from "../helpers/hooks-socket.js";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, sessions, sessionEvents, hosts, projects } = await import("../../src/db/schema.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { defaultDeriveStatusInfo } = await import("../../src/services/session-status.js");
const { enqueueTask } = await import("../../src/services/task-claim.js");
const { parkRateLimitedTask, PARKABLE_RATE_LIMIT_STATUSES } =
  await import("../../src/services/task-rate-limit-park.js");
const { readRateLimitReset } = await import("../../src/services/rate-limit-reset.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const sessionLifecycle = await import("../../src/services/session-lifecycle.js");
const githubSync = await import("../../src/services/task-github-sync.js");
const { MinimaxPlanResetReader, setMinimaxPlanResetReader } =
  await import("../../src/services/minimax-plan-reset.js");

const tmpDb = path.join(os.tmpdir(), `task-rate-limit-park-${process.pid}.db`);

function rollout(message: string, variant: string | null): string {
  return (
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-1",
        error: variant === null ? null : { message, codex_error_info: variant },
      },
    }) + "\n"
  );
}

async function setup(message: string, variant: string | null = "usage_limit_exceeded") {
  const app = await buildApp();
  const project = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name: `p-${Math.random()}`, cwd: "/tmp" },
  });
  const projectId = project.json().id as number;
  const backend = { terminate: vi.fn().mockResolvedValue(undefined) };
  vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(
    backend as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>,
  );
  const session = app.db
    .insert(sessions)
    .values({ projectId, command: "codex", status: "active" })
    .returning()
    .get();
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-park-"));
  const dir = path.join(codexHome, "sessions", "2026", "11", "11");
  fs.mkdirSync(dir, { recursive: true });
  const transcriptPath = path.join(dir, "rollout-test.jsonl");
  fs.writeFileSync(transcriptPath, rollout(message, variant));
  vi.spyOn(app.pty, "codexTranscriptPathSessions").mockReturnValue([
    { id: String(session.id), transcriptPath, codexHome },
  ]);
  const reset = new Date(Date.now() + 6 * 60 * 60 * 1000);
  reset.setMilliseconds(0);
  const task = app.db
    .insert(tasks)
    .values({
      projectId,
      title: "park me",
      status: "in_progress",
      sessionId: session.id,
      claimedAt: new Date(),
      startedAt: new Date(),
      lastRateLimitAt: new Date(),
      branchName: "mullion/task-1-park-me",
      worktreePath: "/tmp/park-me",
      agent: "claude",
    })
    .returning()
    .get();
  const load = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
  const sessionStatus = () =>
    app.db.select().from(sessions).where(eq(sessions.id, session.id)).get()!.status;
  return { app, projectId, session, task, load, sessionStatus, reset, codexHome, backend };
}

describe("parkRateLimitedTask (#2940)", () => {
  it("parks only statuses where the turn is already over", () => {
    for (const status of ["api_error", "finished", "idle", "needs_input"]) {
      expect(PARKABLE_RATE_LIMIT_STATUSES.has(status)).toBe(true);
    }
    for (const live of [
      "working",
      "compacting",
      "subagent",
      "background",
      "awaiting_permission",
      "awaiting_plan",
      "tool_failure",
      "suspended",
    ]) {
      expect(PARKABLE_RATE_LIMIT_STATUSES.has(live)).toBe(false);
    }
  });

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  it("kills the worker and parks the task ready until the parsed reset", async () => {
    const reset = new Date(Date.now() + 6 * 60 * 60 * 1000);
    reset.setMilliseconds(0);
    const { app, projectId, session, task, load, sessionStatus } = await setup(
      `usage limit reached; try again at ${reset.toISOString()}`,
    );

    const syncSpy = vi.spyOn(githubSync, "syncTaskTransition").mockResolvedValue(undefined);
    const parked = await parkRateLimitedTask(app, task, session.id, projectId);

    expect(parked).toBe(true);
    // The issue is told why the task went quiet, and when it resumes.
    expect(syncSpy).toHaveBeenCalledWith(
      app,
      expect.objectContaining({ id: task.id, status: "ready" }),
      expect.objectContaining({ id: projectId }),
      "rate_limited",
      { resumeAt: reset },
    );
    expect(sessionStatus()).toBe("killed");
    const row = load();
    expect(row.status).toBe("ready");
    expect(row.sessionId).toBeNull();
    expect(row.claimedAt).toBeNull();
    expect(row.startedAt).toBeNull();
    expect(row.resumeQueued).toBe(true);
    expect(row.branchName).toBe("mullion/task-1-park-me");
    expect(row.failureReason).toBe("rate limited; held until the provider reset");
    expect(row.rateLimitUntil?.toISOString()).toBe(reset.toISOString());
    expect(await parkRateLimitedTask(app, row, session.id, projectId)).toBe(false);

    const claimed = await enqueueTask(app, task.id, { auto: false });
    expect(claimed.ok).toBe(true);
    const after = load();
    expect(after.status).toBe("claimed");
    expect(after.rateLimitUntil).toBeNull();
    expect(after.resumeQueued).toBe(true);
    expect(after.branchName).toBe("mullion/task-1-park-me");
    expect(after.worktreePath).toBe("/tmp/park-me");
    await app.close();
  });

  // #3984 — the reset used to be dropped because flush() writes nothing
  // while event persistence is off (the default). This goes through the hook
  // socket, not an inserted session_events row.
  it("parks from a hook-delivered rate_limit stop_failure when event persistence is off", async () => {
    const { app, projectId, session, task, load } = await setup("unused");
    vi.spyOn(app.pty, "codexTranscriptPathSessions").mockReturnValue([]);
    vi.spyOn(githubSync, "syncTaskTransition").mockResolvedValue(undefined);
    const reset = new Date(Date.now() + 6 * 60 * 60 * 1000);
    reset.setMilliseconds(0);
    const details = `usage limit reached; try again at ${reset.toISOString()}`;
    const pty = openSession(app, { id: String(session.id), command: "claude", projectId });
    const socket = await handshake(app, pty.hookToken);
    try {
      socket.write(
        `${JSON.stringify({
          kind: "stop_failure",
          error: "rate_limit",
          errorType: "rate_limit",
          errorDetails: details,
        })}\n`,
      );

      const deadline = Date.now() + 12_000;
      let row: { kind: string; payload: string | null } | undefined;
      while (Date.now() < deadline) {
        row = app.db
          .select()
          .from(sessionEvents)
          .where(eq(sessionEvents.sessionId, session.id))
          .all()
          .find((event) => event.kind === "stop_failure");
        if (row) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(row?.kind).toBe("stop_failure");
      const stored = app.db
        .select()
        .from(sessionEvents)
        .where(eq(sessionEvents.sessionId, session.id))
        .all();
      expect(stored.every((event) => event.kind === "stop_failure")).toBe(true);

      const read = readRateLimitReset(app, session.id);
      expect(read.reset?.toISOString()).toBe(reset.toISOString());
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(true);
      expect(load().status).toBe("ready");
      expect(load().rateLimitUntil?.toISOString()).toBe(reset.toISOString());
    } finally {
      socket.destroy();
      await app.close();
    }
  });

  // #4609 — the remote host resolved the reset in its own zone, so the text,
  // read in this process's zone, must not decide the park time.
  it("parks a remote worker until its event's resetAt through the reconciler tick", async () => {
    vi.spyOn(githubSync, "syncTaskTransition").mockResolvedValue(undefined);
    const { app, session, projectId, load } = await setup("unused");
    vi.spyOn(app.pty, "codexTranscriptPathSessions").mockReturnValue([]);
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { enabled: "on" } },
    });
    app.db.insert(hosts).values({ id: "mac", name: "mac" }).run();
    app.db.update(projects).set({ hostId: "mac" }).where(eq(projects.id, projectId)).run();
    app.db.update(sessions).set({ hostId: "mac" }).where(eq(sessions.id, session.id)).run();
    const info = {
      ...defaultDeriveStatusInfo(null),
      alive: true,
      errorState: "api_error",
      errorDetail: "rate_limit",
      errorAt: Date.now(),
    };
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue({
      liveStatus: vi.fn().mockResolvedValue({ [String(session.id)]: info }),
      terminate: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>);
    const reset = new Date(Date.now() + 3 * 3_600_000);
    reset.setMilliseconds(0);
    app.db
      .insert(sessionEvents)
      .values({
        sessionId: session.id,
        seq: 1,
        kind: "stop_failure",
        ts: Date.now(),
        payload: JSON.stringify({
          error: "You've hit your usage limit, try again at 8:00 PM.",
          errorType: "rate_limit",
          resetAt: reset.toISOString(),
        }),
      })
      .run();

    await reconcileTasks(app);

    expect(load().status).toBe("ready");
    expect(load().rateLimitUntil?.toISOString()).toBe(reset.toISOString());
    await app.close();
  });

  it("leaves the task in grace when the message has no future reset", async () => {
    const { app, projectId, session, task, load, sessionStatus } = await setup(
      "exceeded retry limit, last status: 429",
    );
    expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
    expect(load().status).toBe("in_progress");
    expect(sessionStatus()).toBe("active");
    await app.close();
  });

  it("leaves the task in grace when the reset is already past", async () => {
    const past = new Date(Date.now() - 60_000);
    past.setMilliseconds(0);
    const { app, projectId, session, task, load, sessionStatus } = await setup(
      `try again at ${past.toISOString()}`,
    );
    expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
    expect(load().status).toBe("in_progress");
    expect(sessionStatus()).toBe("active");
    await app.close();
  });

  it("parks a time-only phrase until its next occurrence, and not a clean completion", async () => {
    vi.spyOn(githubSync, "syncTaskTransition").mockResolvedValue(undefined);
    const timed = await setup("try again at 8:00 PM");
    expect(
      await parkRateLimitedTask(timed.app, timed.task, timed.session.id, timed.projectId),
    ).toBe(true);
    const until = timed.load().rateLimitUntil!;
    expect(until.getHours()).toBe(20);
    expect(until.getMinutes()).toBe(1);
    expect(until.getTime()).toBeGreaterThan(Date.now());
    expect(until.getTime() - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    await timed.app.close();

    const clean = await setup("done", null);
    expect(
      await parkRateLimitedTask(clean.app, clean.task, clean.session.id, clean.projectId),
    ).toBe(false);
    expect(clean.load().status).toBe("in_progress");
    await clean.app.close();
  });

  it("does not park a reviewing task or one outside grace", async () => {
    const reviewing = await setup("try again at 2030-01-02T01:00:00.000Z");
    reviewing.app.db
      .update(tasks)
      .set({ status: "reviewing" })
      .where(eq(tasks.id, reviewing.task.id))
      .run();
    const reviewingRow = reviewing.load();
    expect(
      await parkRateLimitedTask(
        reviewing.app,
        reviewingRow,
        reviewing.session.id,
        reviewing.projectId,
      ),
    ).toBe(false);
    expect(reviewing.sessionStatus()).toBe("active");
    await reviewing.app.close();

    const stale = await setup("try again at 2030-01-02T01:00:00.000Z");
    stale.app.db
      .update(tasks)
      .set({ lastRateLimitAt: new Date(Date.now() - 10 * 60 * 60 * 1000) })
      .where(eq(tasks.id, stale.task.id))
      .run();
    expect(
      await parkRateLimitedTask(stale.app, stale.load(), stale.session.id, stale.projectId),
    ).toBe(false);
    expect(stale.sessionStatus()).toBe("active");
    await stale.app.close();
  });

  it("does not park when terminate fails, leaving the session active", async () => {
    const { app, projectId, session, task, load, sessionStatus, backend } = await setup(
      `try again at ${new Date(Date.now() + 3_600_000).toISOString()}`,
    );
    backend.terminate.mockRejectedValueOnce(new Error("host down"));
    expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
    expect(load().status).toBe("in_progress");
    expect(load().rateLimitUntil).toBeNull();
    expect(sessionStatus()).toBe("active");
    expect(backend.terminate).toHaveBeenCalledWith(String(session.id));
    await app.close();
  });

  it("does not change the task when the kill fails", async () => {
    const { app, projectId, session, task, load, sessionStatus } = await setup(
      `try again at ${new Date(Date.now() + 3_600_000).toISOString()}`,
    );
    vi.spyOn(sessionLifecycle, "killSession").mockRejectedValueOnce(new Error("terminate down"));
    expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
    expect(load().status).toBe("in_progress");
    expect(load().rateLimitUntil).toBeNull();
    expect(sessionStatus()).toBe("active");
    vi.restoreAllMocks();
    await app.close();
  });

  describe("cap (#3234)", () => {
    const AGY = (dur: string) =>
      `generating and executing: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${dur}.`;

    // The hook's own stop_failure event, as PtyManager persists it.
    function stopFailure(
      app: Awaited<ReturnType<typeof setup>>["app"],
      sessionId: number,
      error: string,
      ts = Date.now(),
    ) {
      app.db
        .insert(sessionEvents)
        .values({ sessionId, seq: 1, kind: "stop_failure", ts, payload: JSON.stringify({ error }) })
        .run();
    }

    // An agy-shaped worker: no Codex rollout, a task with no worktree to salvage.
    async function agySetup() {
      const ctx = await setup("unused");
      vi.spyOn(ctx.app.pty, "codexTranscriptPathSessions").mockReturnValue([]);
      ctx.app.db.update(tasks).set({ worktreePath: null }).where(eq(tasks.id, ctx.task.id)).run();
      vi.spyOn(githubSync, "syncTaskTransition").mockResolvedValue(undefined);
      return ctx;
    }

    it("parks an agy task until now + the stated duration, within the cap", async () => {
      const { app, projectId, session, task, load, sessionStatus } = await agySetup();
      const errorAt = Date.now();
      stopFailure(app, session.id, AGY("5h30m"), errorAt);
      const ok = await parkRateLimitedTask(app, task, session.id, projectId);
      expect(ok).toBe(true);
      const row = load();
      expect(row.status).toBe("ready");
      expect(row.rateLimitMessage).toBe(AGY("5h30m"));
      expect(row.rateLimitUntil?.getTime()).toBe(
        Math.floor((errorAt + 5.5 * 3600_000) / 1000) * 1000,
      );
      expect(sessionStatus()).toBe("killed");
      await app.close();
    });

    it("fails agy's 102h reset as rate-limited, naming the quota and the reset", async () => {
      const { app, projectId, session, task, load, sessionStatus } = await agySetup();
      stopFailure(app, session.id, AGY("102h16m12s"));
      const ok = await parkRateLimitedTask(app, task, session.id, projectId);
      expect(ok).toBe(true);
      const row = load();
      expect(row.status).toBe("failed");
      expect(row.needsHumanReason).toBe("rate-limited");
      expect(row.rateLimitUntil!.getTime()).toBeGreaterThan(Date.now() + 100 * 3600_000);
      expect(row.failureReason).toContain("Individual quota reached");
      expect(row.failureReason).toContain("24h park limit");
      expect(sessionStatus()).toBe("killed");
      await app.close();
    });

    it("leaves a beyond-cap task on grace when the session cannot be terminated", async () => {
      const { app, projectId, session, task, load, sessionStatus, backend } = await agySetup();
      stopFailure(app, session.id, AGY("102h16m12s"));
      backend.terminate.mockRejectedValueOnce(new Error("host down"));
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
      expect(load().status).toBe("in_progress");
      expect(sessionStatus()).toBe("active");
      await app.close();
    });

    it("applies the cap to a Codex reset too", async () => {
      const reset = new Date(Date.now() + 48 * 3600_000);
      reset.setMilliseconds(0);
      const { app, projectId, session, task, load } = await setup(
        `usage limit reached; try again at ${reset.toISOString()}`,
      );
      app.db.update(tasks).set({ worktreePath: null }).where(eq(tasks.id, task.id)).run();
      vi.spyOn(githubSync, "syncTaskTransition").mockResolvedValue(undefined);
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(true);
      const row = load();
      expect(row.status).toBe("failed");
      expect(row.needsHumanReason).toBe("rate-limited");
      expect(row.rateLimitUntil?.toISOString()).toBe(reset.toISOString());
      await app.close();
    });

    it("stays on grace when the session has no stop_failure event to read", async () => {
      const { app, projectId, session, task, load } = await agySetup();
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
      expect(load().status).toBe("in_progress");
      await app.close();
    });

    it("leaves the task on grace when no reset can be parsed", async () => {
      const { app, projectId, session, task, load, sessionStatus } = await agySetup();
      stopFailure(app, session.id, "RESOURCE_EXHAUSTED (code 429): try later");
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
      expect(load().status).toBe("in_progress");
      expect(sessionStatus()).toBe("active");
      await app.close();
    });

    it("never parks when the cap is 0", async () => {
      const { app, projectId, session, task, load } = await agySetup();
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { taskMaster: { rateLimitMaxParkHours: 0 } },
      });
      stopFailure(app, session.id, AGY("1h"));
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(true);
      expect(load().status).toBe("failed");
      expect(load().needsHumanReason).toBe("rate-limited");
      await app.close();
    });
  });

  describe("MiniMax Token Plan (#3726)", () => {
    const MCODE_QUOTA = "Usage limit reached. (mcode error code 42212)";

    /** A worker whose latest stop_failure is `error`, on `command`, with the
     * plan endpoint answering through a fake reader. */
    async function minimaxSetup(opts: {
      command?: string;
      model?: string | null;
      hostId?: string | null;
      error?: string;
      planReset: Date | null;
      /** Seed an older event that stated a reset which has already passed. */
      olderExpiredReset?: boolean;
    }) {
      const ctx = await setup("unused");
      // The cap tests above leave a cap of 0 in the shared database: inherit
      // the default (24h) again.
      await ctx.app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { taskMaster: { rateLimitMaxParkHours: -1 } },
      });
      vi.spyOn(ctx.app.pty, "codexTranscriptPathSessions").mockReturnValue([]);
      ctx.app.db.update(tasks).set({ worktreePath: null }).where(eq(tasks.id, ctx.task.id)).run();
      ctx.app.db
        .update(sessions)
        .set({
          command: opts.command ?? "mcode",
          model: opts.model === undefined ? "minimax/MiniMax-M3.1-Flash" : opts.model,
          hostId: opts.hostId ?? null,
        })
        .where(eq(sessions.id, ctx.session.id))
        .run();
      vi.spyOn(githubSync, "syncTaskTransition").mockResolvedValue(undefined);
      if (opts.olderExpiredReset) {
        // An older event that stated a reset which has already passed. The
        // quota row below is newer, so `expired` must describe that row, not
        // this one, or the MiniMax plan read is never asked (#3806 review).
        ctx.app.db
          .insert(sessionEvents)
          .values({
            sessionId: ctx.session.id,
            seq: 1,
            kind: "stop_failure",
            ts: Date.now() - 3 * 3_600_000,
            payload: JSON.stringify({
              error: "RESOURCE_EXHAUSTED (code 429): Individual quota. Resets in 1h.",
            }),
          })
          .run();
      }
      ctx.app.db
        .insert(sessionEvents)
        .values({
          sessionId: ctx.session.id,
          seq: opts.olderExpiredReset ? 2 : 1,
          kind: "stop_failure",
          ts: Date.now(),
          payload: JSON.stringify({ error: opts.error ?? MCODE_QUOTA }),
        })
        .run();
      const reader = new MinimaxPlanResetReader({
        readCredential: () => ({ token: "fake-token", region: "en" }),
        fetchImpl: () => Promise.reject(new Error("unused")),
      });
      const read = vi.spyOn(reader, "read").mockResolvedValue(opts.planReset);
      setMinimaxPlanResetReader(ctx.app, reader);
      return { ...ctx, read };
    }

    it("parks an mcode quota until the plan's exhausted window ends", async () => {
      const planReset = new Date(Date.now() + 2 * 3600_000);
      const { app, projectId, session, task, load, sessionStatus, read } = await minimaxSetup({
        planReset,
      });
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(true);
      expect(read).toHaveBeenCalledTimes(1);
      const row = load();
      expect(row.status).toBe("ready");
      expect(row.rateLimitUntil?.getTime()).toBe(Math.floor(planReset.getTime() / 1000) * 1000);
      expect(row.rateLimitMessage).toBe(MCODE_QUOTA);
      expect(sessionStatus()).toBe("killed");
      await app.close();
    });

    it("still asks the plan when an older expired reset sits behind the quota", async () => {
      const planReset = new Date(Date.now() + 2 * 3600_000);
      const { app, projectId, session, task, load, read } = await minimaxSetup({
        planReset,
        olderExpiredReset: true,
      });
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(true);
      // The older reset's expiry must not skip the plan read.
      expect(read).toHaveBeenCalledTimes(1);
      expect(load().rateLimitUntil?.getTime()).toBe(Math.floor(planReset.getTime() / 1000) * 1000);
      await app.close();
    });

    it("parks an opencode MiniMax plan quota the same way", async () => {
      const planReset = new Date(Date.now() + 3600_000);
      const { app, projectId, session, task, load } = await minimaxSetup({
        command: "opencode",
        model: "minimax-coding-plan/MiniMax-M3.1-Flash",
        error:
          "Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)",
        planReset,
      });
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(true);
      expect(load().status).toBe("ready");
      await app.close();
    });

    it("fails a weekly reset beyond the cap as rate-limited", async () => {
      const { app, projectId, session, task, load } = await minimaxSetup({
        planReset: new Date(Date.now() + 3 * 24 * 3600_000),
      });
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(true);
      expect(load().status).toBe("failed");
      expect(load().needsHumanReason).toBe("rate-limited");
      await app.close();
    });

    it("leaves the task on grace when the plan states no reset", async () => {
      const { app, projectId, session, task, load, sessionStatus } = await minimaxSetup({
        planReset: null,
      });
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
      expect(load().status).toBe("in_progress");
      expect(sessionStatus()).toBe("active");
      await app.close();
    });

    it("never asks MiniMax for a remote-host worker", async () => {
      const { app, projectId, session, task, load, read } = await minimaxSetup({
        hostId: "remote-mac",
        planReset: new Date(Date.now() + 3600_000),
      });
      expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
      expect(read).not.toHaveBeenCalled();
      expect(load().status).toBe("in_progress");
      await app.close();
    });

    it("never asks MiniMax for a failure that is not its plan quota", async () => {
      for (const variant of [
        { error: "The model provider is rate limiting requests." },
        { model: "openai/gpt-5" },
        { command: "claude" },
      ]) {
        const { app, projectId, session, task, read } = await minimaxSetup({
          ...variant,
          planReset: new Date(Date.now() + 3600_000),
        });
        expect(await parkRateLimitedTask(app, task, session.id, projectId)).toBe(false);
        expect(read).not.toHaveBeenCalled();
        await app.close();
      }
    });
  });
});

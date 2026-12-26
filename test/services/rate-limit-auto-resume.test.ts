import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import * as schema from "../../src/db/schema.js";
import { projects, sessions } from "../../src/db/schema.js";
import { HOOK_HANDLERS, type SessionHookContext } from "../../src/services/hook-handlers.js";
import {
  AUTO_RESUME_BUFFER_MS,
  AUTO_RESUME_MAX_AHEAD_MS,
  AUTO_RESUME_MAX_ATTEMPTS,
  AUTO_RESUME_PROMPT,
  cancelAutoResumeIfStale,
  noteAutoResumeDelivered,
  startRateLimitAutoResume,
} from "../../src/services/rate-limit-auto-resume.js";
import {
  SessionMessageQueue,
  type QueuedMessage,
} from "../../src/services/session-message-queue.js";
import { DEFAULT_SETTINGS } from "../../src/services/settings.js";
import type { NotificationEvent } from "../../src/shared/types.js";

// Issue #3985 — automatic continuation after a usage limit resets.
// Runs through HOOK_HANDLERS ("stop_failure", "progress", "tool_done", "session_end")
// with a real in-memory DB, a real SessionMessageQueue, and an injected clock.

const BASE_TIME = Date.parse("2026-06-01T12:00:00Z");

type LiveStub = {
  error: { errorState: "idle" | "api_error" | "tool_failure"; errorDetail: string | null };
  lastGenuineUserInputAt: number | null;
};

function setup(enabled = true) {
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: path.resolve("drizzle") });
  const [project] = db.insert(projects).values({ name: "p", cwd: "/work/p" }).returning().all();
  if (enabled) {
    db.insert(schema.settings)
      .values({
        id: 1,
        data: JSON.stringify({
          ...DEFAULT_SETTINGS,
          sessions: { ...DEFAULT_SETTINGS.sessions, autoResumeAfterRateLimit: true },
        }),
      })
      .run();
  }
  const clock = { now: BASE_TIME };
  const liveMap = new Map<string, LiveStub>();
  const listeners = new Set<(event: NotificationEvent) => void>();
  const delivered: string[] = [];
  let seq = 0;

  const emit = (
    sessionId: number,
    kind: NotificationEvent["kind"],
    payload: Record<string, unknown>,
  ) => {
    const event: NotificationEvent = { seq: ++seq, sessionId, kind, payload, ts: clock.now };
    for (const listener of listeners) listener(event);
  };

  const pty = {
    get: (id: string) => liveMap.get(id),
    onEvent: (listener: (event: NotificationEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    codexTranscriptPathSessions: () => [],
  };

  const app = {
    db,
    pty,
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  } as unknown as FastifyInstance;

  const makeQueue = () =>
    new SessionMessageQueue({
      db,
      now: () => clock.now,
      tickMs: 50_000,
      check: async (message) => {
        if (cancelAutoResumeIfStale(app, queue, message)) return { state: "wait" };
        return { state: "ready" };
      },
      deliver: async (message: QueuedMessage) => {
        delivered.push(message.text);
        return { ok: true };
      },
      onChange: (message) => noteAutoResumeDelivered(app, message),
    });

  let queue = makeQueue();
  let service = startRateLimitAutoResume(app, { queue, now: () => clock.now });

  const addSession = (over: Partial<typeof sessions.$inferInsert> = {}) => {
    const row = db
      .insert(sessions)
      .values({
        projectId: project!.id,
        command: "claude",
        status: "active",
        cwd: "/work/p",
        ...over,
      })
      .returning()
      .get()!;
    liveMap.set(String(row.id), {
      error: { errorState: "idle", errorDetail: null },
      lastGenuineUserInputAt: null,
    });
    return row;
  };

  const hookCtx = (sessionId: number): SessionHookContext => {
    const live = liveMap.get(String(sessionId))!;
    return {
      now: clock.now,
      id: String(sessionId),
      cwd: "/work/p",
      liveCwd: null,
      liveBranch: null,
      agentSessionId: null,
      agentTranscriptPath: null,
      fileChangeQueue: Promise.resolve(),
      toolInFlight: null,
      turnResumedAt: null,
      turnOpen: false,
      gitIgnoreDirCache: new Map(),
      gateState: "idle",
      gatePrompt: null,
      gateAt: null,
      promoteState: "idle",
      promoteSummary: null,
      promoteSuggestedBaseRef: null,
      promoteAt: null,
      permissionState: "idle",
      permissionAt: null,
      pendingPermissionTool: null,
      planState: "idle",
      planAt: null,
      questionState: "idle",
      questionHeader: null,
      questionAt: null,
      elicitationState: "idle",
      elicitationServer: null,
      elicitationAt: null,
      get errorState() {
        return live.error.errorState;
      },
      set errorState(v: "idle" | "api_error" | "tool_failure") {
        live.error.errorState = v;
      },
      errorAt: null,
      get errorDetail() {
        return live.error.errorDetail;
      },
      set errorDetail(v: string | null) {
        live.error.errorDetail = v;
      },
      errorTransient: false,
      lastAssistantMessage: null,
      currentTodo: null,
      lastTurnEndedAt: null,
      turnEndHandled: false,
      turnEndPingSent: false,
      turnPromptSource: null,
      workFinishedAt: null,
      backgroundTasks: [],
      backgroundTasksAt: null,
      compactState: "idle",
      compactAt: null,
      subagentCount: 0,
      subagentCountAt: null,
      endedReason: null,
      exitCode: null,
      emitEvent: (kind, payload) => emit(sessionId, kind, payload),
      emitAttentionSignalWithExtras: vi.fn(),
      emitAttentionSignalDeferred: vi.fn(),
      cancelDeferred: vi.fn(),
      markStateDirty: vi.fn(),
      clearIfConfirmedKind: vi.fn(),
      clearAttention: vi.fn(),
      resolveDeferredTurnEnd: vi.fn(),
      setBackgroundTasks: vi.fn(),
      bumpSubagentActivity: vi.fn(),
      recordSubagentStart: vi.fn(),
      recordSubagentStop: vi.fn(),
      interruptSubagents: vi.fn(),
      registerPendingGate: vi.fn(),
      resolveGate: vi.fn(),
      pendingGateIds: () => [],
    };
  };

  const fireStopFailure = (
    sessionId: number,
    message: { error: string; errorType?: string; errorDetails?: string },
  ) => {
    HOOK_HANDLERS.get("stop_failure")!(hookCtx(sessionId), { kind: "stop_failure", ...message });
  };

  const fireHook = (sessionId: number, kind: string, payload: Record<string, unknown>) => {
    HOOK_HANDLERS.get(kind)!(hookCtx(sessionId), { kind, ...payload } as never);
  };

  const restart = () => {
    service.stop();
    queue.stop();
    queue = makeQueue();
    service = startRateLimitAutoResume(app, { queue, now: () => clock.now });
  };

  const row = (id: number) => db.select().from(sessions).where(eq(sessions.id, id)).get()!;
  const getQueue = () => queue;
  const stop = () => {
    service.stop();
    queue.stop();
    sqlite.close();
  };

  return {
    db,
    clock,
    liveMap,
    delivered,
    emit,
    addSession,
    fireStopFailure,
    fireHook,
    restart,
    row,
    getQueue,
    stop,
  };
}

describe("rate-limit auto-resume (#3985)", () => {
  let ctx: ReturnType<typeof setup> | null = null;
  afterEach(() => {
    ctx?.stop();
    ctx = null;
  });

  it("is off by default and schedules nothing when disabled", () => {
    ctx = setup(false);
    const s = ctx.addSession();
    ctx.fireStopFailure(s.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "RESOURCE_EXHAUSTED Resets in 2h",
    });
    expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(0);
  });

  it("queues one system prompt 1 minute after the reset and ignores duplicates", () => {
    ctx = setup(true);
    const s = ctx.addSession();
    ctx.fireStopFailure(s.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "RESOURCE_EXHAUSTED Resets in 2h",
    });
    ctx.fireStopFailure(s.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "RESOURCE_EXHAUSTED Resets in 3h",
    });
    const queued = ctx.getQueue().queuedFor(s.id);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.source).toBe("system");
    expect(queued[0]!.text).toBe(AUTO_RESUME_PROMPT);
    expect(queued[0]!.notBefore).toBe(BASE_TIME + 2 * 3_600_000 + AUTO_RESUME_BUFFER_MS);
  });

  it("ignores task sessions, non-rate-limit errors, missing reset, and resets > 7 days", () => {
    ctx = setup(true);
    const taskSession = ctx.addSession({ taskId: 42 });
    const plain = ctx.addSession();
    ctx.fireStopFailure(taskSession.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "Resets in 1h",
    });
    ctx.fireStopFailure(plain.id, {
      error: "overloaded",
      errorType: "overloaded",
      errorDetails: "Resets in 1h",
    });
    ctx.fireStopFailure(plain.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "Usage limit hit (soft limit, no reset time)",
    });
    ctx.fireStopFailure(plain.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "Resets in 200h",
    });
    expect(ctx.getQueue().queuedFor(taskSession.id)).toHaveLength(0);
    expect(ctx.getQueue().queuedFor(plain.id)).toHaveLength(0);
    expect(200 * 3_600_000).toBeGreaterThan(AUTO_RESUME_MAX_AHEAD_MS);
  });

  it("keeps a pending resume and its streak through the idle_prompt after the failure", () => {
    ctx = setup(true);
    const s = ctx.addSession({ autoResumeAttempts: 2 });
    ctx.fireStopFailure(s.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "Resets in 1h",
    });

    ctx.fireHook(s.id, "progress", { phase: "done", source: "idle_prompt" });

    expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(1);
    expect(ctx.row(s.id).autoResumeAttempts).toBe(2);
  });

  it("cancels on progress, human input, or exit", () => {
    ctx = setup(true);
    const s = ctx.addSession();

    const schedule = () => {
      ctx!.fireStopFailure(s.id, {
        error: "rate_limit",
        errorType: "rate_limit",
        errorDetails: "Resets in 1h",
      });
      expect(ctx!.getQueue().queuedFor(s.id)).toHaveLength(1);
    };

    schedule();
    ctx.fireHook(s.id, "progress", { phase: "thinking" });
    expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(0);

    schedule();
    ctx.fireHook(s.id, "tool_done", { tool: "Bash" });
    expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(0);

    schedule();
    ctx.emit(s.id, "status_change", { reason: "genuine_user_input" });
    expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(0);

    schedule();
    ctx.fireHook(s.id, "session_end", { reason: "exit" });
    expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(0);
  });

  it("cancels before delivery if the human typed after scheduling", async () => {
    ctx = setup(true);
    const s = ctx.addSession();
    ctx.fireStopFailure(s.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "Resets in 1h",
    });
    const [msg] = ctx.getQueue().queuedFor(s.id);
    await ctx.getQueue().tick(); // let enqueue()'s background tick finish before advancing clock
    ctx.liveMap.get(String(s.id))!.lastGenuineUserInputAt = BASE_TIME + 5_000;
    ctx.clock.now = BASE_TIME + 3_600_000 + AUTO_RESUME_BUFFER_MS + 1;
    await ctx.getQueue().tick();
    expect(ctx.delivered).toHaveLength(0);
    expect(ctx.getQueue().get(msg!.id)?.status).toBe("cancelled");
  });

  it("survives a restart and stops after 3 consecutive continues without a completed turn", async () => {
    ctx = setup(true);
    const s = ctx.addSession();

    for (let i = 1; i <= AUTO_RESUME_MAX_ATTEMPTS; i++) {
      ctx.fireStopFailure(s.id, {
        error: "rate_limit",
        errorType: "rate_limit",
        errorDetails: "Resets in 1h",
      });
      expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(1);
      ctx.restart();
      ctx.clock.now += 3_600_000 + AUTO_RESUME_BUFFER_MS + 1;
      await ctx.getQueue().tick();
      expect(ctx.delivered).toHaveLength(i);
      expect(ctx.row(s.id).autoResumeAttempts).toBe(i);
    }

    // 4th limit hit with no completed turn: stops scheduling.
    ctx.fireStopFailure(s.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "Resets in 1h",
    });
    expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(0);

    // Completing a turn resets the streak and allows scheduling again.
    ctx.fireHook(s.id, "progress", { phase: "done" });
    expect(ctx.row(s.id).autoResumeAttempts).toBe(0);
    ctx.fireStopFailure(s.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "Resets in 1h",
    });
    expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(1);
  });

  it("does not reset attempts or cancel pending on git_branch, cwd_changed, or error-terminated Stop", async () => {
    ctx = setup(true);
    const s = ctx.addSession();

    for (let i = 1; i <= AUTO_RESUME_MAX_ATTEMPTS; i++) {
      // agy bundles progress: done (terminatedByError: true) ahead of stop_failure.
      ctx.fireHook(s.id, "progress", { phase: "done", terminatedByError: true });
      ctx.fireStopFailure(s.id, {
        error: "rate_limit",
        errorType: "rate_limit",
        errorDetails: "Resets in 1h",
      });
      expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(1);

      // Non-turn status_change { phase: "done" } hooks must neither cancel nor reset.
      ctx.fireHook(s.id, "git_branch", { branch: "feat/test" });
      ctx.fireHook(s.id, "cwd_changed", { cwd: "/work/other" });
      expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(1);

      await ctx.getQueue().tick(); // let enqueue()'s background tick finish before advancing clock
      ctx.clock.now += 3_600_000 + AUTO_RESUME_BUFFER_MS + 1;
      await ctx.getQueue().tick();
      expect(ctx.row(s.id).autoResumeAttempts).toBe(i);
    }

    // 4th agy error-terminated Stop must still be blocked by the 3-strike limit.
    ctx.fireHook(s.id, "progress", { phase: "done", terminatedByError: true });
    ctx.fireStopFailure(s.id, {
      error: "rate_limit",
      errorType: "rate_limit",
      errorDetails: "Resets in 1h",
    });
    expect(ctx.row(s.id).autoResumeAttempts).toBe(AUTO_RESUME_MAX_ATTEMPTS);
    expect(ctx.getQueue().queuedFor(s.id)).toHaveLength(0);
  });
});

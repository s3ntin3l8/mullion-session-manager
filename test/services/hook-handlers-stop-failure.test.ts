// The stop_failure handler's own derivation of the session's error detail
// (hook-handlers.ts).
//
// Its own file: it exercises src/services/hook-handlers.ts's derivation
// directly, against a fake session context rather than a real Session — the
// Session-side behaviour lives in test/services/pty-manager-*.test.ts.
//
// Issue #2505 — the detail this handler derives is what the "no commits"
// failure reason quotes (checkReviewingGate, task-reconciler.ts). A provider
// error that ended the turn must be NAMED there, or the task card reads as
// if the agent gave up.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HOOK_HANDLERS, type SessionHookContext } from "../../src/services/hook-handlers.js";
import type { HookMessage } from "../../src/services/hook-protocol.js";
import MullionHookEmitterDefault from "../../src/hooks/opencode-plugin.js";
import { isRateLimitGraceActive } from "../../src/services/task-rate-limit-grace.js";
import { deriveSessionStatus } from "../../src/services/session-status.js";
import {
  createPtyManagerFixture,
  destroyPtyManagerFixture,
  resetPtyManagerMocks,
  spawnSession,
} from "../helpers/pty-manager-harness.js";

// Factories load the harness themselves: they are hoisted above this file's imports.
const { harness } = vi.hoisted(() => ({
  harness: () => import("../helpers/pty-manager-harness.js"),
}));
vi.mock("node-pty", async () => (await harness()).nodePtyMock());
vi.mock("../../src/services/bundle-sync.js", async () => (await harness()).bundleSyncMock());
vi.mock("node:child_process", async (importOriginal) =>
  (await harness()).childProcessMock(await importOriginal()),
);
vi.mock("../../src/services/cgroup-inventory.js", async () =>
  (await harness()).cgroupInventoryMock(),
);

const { PtyManager } = await import("../../src/services/pty-manager.js");

/**
 * The slice of the session context the stop_failure handler touches. The
 * handler is exercised directly (rather than through a real Session) because
 * the derivation under test is the only thing it does with these fields.
 */
function fakeContext() {
  return {
    now: Date.now(),
    errorState: "idle",
    errorAt: null,
    errorDetail: null,
    lastTurnEndedAt: null,
    cancelDeferred: vi.fn(),
    interruptSubagents: vi.fn(),
    emitEvent: vi.fn(),
    emitAttentionSignalDeferred: vi.fn(),
  };
}

function stopFailure(message: HookMessage, ctx: ReturnType<typeof fakeContext>) {
  const handler = HOOK_HANDLERS.get("stop_failure");
  expect(handler).toBeDefined();
  handler!(ctx as unknown as SessionHookContext, message);
  return ctx;
}

describe("the stop_failure handler — the session's error detail (issue #2505)", () => {
  it("keeps the rate_limit label: it is the exact string the grace window matches on", () => {
    const ctx = stopFailure(
      {
        kind: "stop_failure",
        error: "Token Plan usage limit reached (2056)",
        errorType: "rate_limit",
      },
      fakeContext(),
    );

    expect(ctx.errorState).toBe("api_error");
    expect(ctx.errorDetail).toBe("rate_limit");
  });

  it("keeps a classification label when the adapter sent one", () => {
    const ctx = stopFailure(
      { kind: "stop_failure", error: "bad key", errorType: "provider.auth" },
      fakeContext(),
    );

    expect(ctx.errorDetail).toBe("provider.auth");
  });

  // Claude Code's StopFailure and agy's Stop carry the provider's message in
  // `error` and classify only the failures they recognize — an unrecognized
  // provider error arrived with no detail at all, and the failure reason had
  // nothing to show.
  it("falls back to the failing hook's own error text", () => {
    const ctx = stopFailure(
      { kind: "stop_failure", error: "API Error: 529 model overloaded" },
      fakeContext(),
    );

    expect(ctx.errorState).toBe("api_error");
    expect(ctx.errorDetail).toBe("API Error: 529 model overloaded");
  });

  it("prefers the adapter's free-text detail over the raw error text", () => {
    const ctx = stopFailure(
      { kind: "stop_failure", error: "unknown", errorDetails: "the provider said no" },
      fakeContext(),
    );

    expect(ctx.errorDetail).toBe("the provider said no");
  });

  it("has no detail for an empty error", () => {
    const ctx = stopFailure({ kind: "stop_failure", error: "" }, fakeContext());

    expect(ctx.errorDetail).toBeNull();
  });

  // The whole chain of issue #2505, end to end: the opencode plugin
  // classifies the provider's plan-exhausted message, this handler turns
  // that classification into the session's error detail, and the grace
  // window recognizes it — so the task is deferred instead of failed.
  it("defers a MiniMax plan-exhausted turn through the grace window", () => {
    const { mapOpenCodeEvent } = MullionHookEmitterDefault as typeof MullionHookEmitterDefault & {
      mapOpenCodeEvent: (event: unknown) => HookMessage[] | null;
    };
    const messages = mapOpenCodeEvent({
      type: "session.execution.failed",
      data: {
        error: {
          type: "provider.error",
          message:
            "Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)",
        },
      },
    });
    const ctx = stopFailure(messages![0], fakeContext());

    expect(ctx.errorDetail).toBe("rate_limit");
    expect(
      isRateLimitGraceActive(
        { errorState: ctx.errorState, errorDetail: ctx.errorDetail },
        { lastRateLimitAt: new Date() },
        { graceMinutes: 60, hasCommitsPastBase: false },
      ),
    ).toBe(true);
  });
});

// Claude Code's `idle_prompt` follows a StopFailure about a minute later. It
// goes through a real Session's hook ingest, so status and attention are the
// ones a route would read.
describe("an idle_prompt after a stop_failure (issue #4199)", () => {
  const idlePrompt = { kind: "progress", phase: "done", source: "idle_prompt" } as const;

  let fixture: ReturnType<typeof createPtyManagerFixture>;

  beforeEach(() => {
    resetPtyManagerMocks();
    fixture = createPtyManagerFixture(PtyManager);
  });
  afterEach(async () => {
    await destroyPtyManagerFixture(fixture);
  });

  type Spawned = ReturnType<InstanceType<typeof PtyManager>["getOrCreate"]>;

  async function failedSession() {
    const session = await spawnSession(fixture.manager);
    const events: { kind: string; payload: Record<string, unknown> }[] = [];
    session.onEvent((event) => events.push(event));
    session.emitHookEvent({ kind: "stop_failure", error: "limit", errorType: "rate_limit" });
    return { session, events };
  }

  const status = (session: Spawned) =>
    deriveSessionStatus({ dbStatus: "active", info: session.toInfo() });

  it("leaves the session on the error: no turn end, no agentIdle", async () => {
    const { session, events } = await failedSession();
    const errorAt = session.toInfo().errorAt;

    session.emitHookEvent(idlePrompt);
    session.tick(Date.now() + 10_000);

    expect(status(session)).toMatchObject({ status: "rate_limited", detail: "rate_limit" });
    expect(session.toInfo()).toMatchObject({ errorAt, lastTurnEndedAt: null });
    expect(events.filter((e) => e.payload.signal === "agentIdle")).toEqual([]);
    expect(events.some((e) => e.payload.turnCompleted === true)).toBe(false);
  });

  it("is still cleared by the next turn", async () => {
    const { session } = await failedSession();
    session.emitHookEvent(idlePrompt);
    session.emitHookEvent({ kind: "turn_start" });
    expect(session.toInfo().errorState).toBe("idle");
  });

  // Task Master reads this to know the CLI carried on by itself (#4360).
  it.each([
    { kind: "turn_start" } as const,
    { kind: "progress", phase: "generating" } as const,
    { kind: "tool_done", tool: "Bash" } as const,
  ])("stamps turnResumedAt on $kind", async (message) => {
    const { session } = await failedSession();
    expect(session.toInfo().turnResumedAt).toBeNull();
    session.emitHookEvent(message);
    expect(session.toInfo().turnResumedAt).not.toBeNull();
  });

  it("is still cleared by a real Stop", async () => {
    const { session } = await failedSession();
    session.emitHookEvent({ kind: "progress", phase: "done" });
    expect(session.toInfo().errorState).toBe("idle");
    expect(session.toInfo().lastTurnEndedAt).not.toBeNull();
    expect(session.toInfo().turnResumedAt).toBeNull();
  });

  it("still ends the turn of a session that is not in an error state", async () => {
    const session = await spawnSession(fixture.manager);
    session.emitHookEvent(idlePrompt);
    expect(status(session).status).toBe("finished");
  });
});

// Claude Code also sends `idle_prompt` about a minute after a normal Stop.
describe("an idle_prompt after a turn that already ended", () => {
  const stop = { kind: "progress", phase: "done" } as const;
  const idlePrompt = { ...stop, source: "idle_prompt" } as const;
  const T0 = Date.parse("2026-12-26T12:00:00Z");

  let fixture: ReturnType<typeof createPtyManagerFixture>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    resetPtyManagerMocks();
    fixture = createPtyManagerFixture(PtyManager);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await destroyPtyManagerFixture(fixture);
  });

  async function startedSession() {
    const session = await spawnSession(fixture.manager);
    const events: { kind: string; payload: Record<string, unknown> }[] = [];
    session.onEvent((event) => events.push(event));
    /** Sends a hook at `seconds` past T0 and lets the settle window elapse. */
    const at = (seconds: number, message: HookMessage) => {
      vi.setSystemTime(T0 + seconds * 1000);
      session.emitHookEvent(message);
      session.tick(Date.now() + 10_000);
    };
    const count = () => ({
      pings: events.filter((e) => e.payload.signal === "agentIdle").length,
      completed: events.filter((e) => e.payload.turnCompleted === true).length,
    });
    at(0, { kind: "turn_start" });
    return { session, at, count, events };
  }

  it("does not end the turn, or ping, a second time", async () => {
    const { session, at, count } = await startedSession();
    at(10, stop);
    at(70, idlePrompt);
    expect(count()).toEqual({ pings: 1, completed: 1 });
    expect(session.toInfo().lastTurnEndedAt).toBe(T0 + 10_000);
  });

  it.each([
    ["a background subagent's tool call", { kind: "tool_done", tool: "Bash" } as const],
    ["an acknowledged Finished notice", null],
  ])("does not end it again after %s", async (_name, message) => {
    const { session, at, count } = await startedSession();
    at(10, stop);
    if (message) at(40, message);
    else session.acknowledgeAttention();
    at(70, idlePrompt);
    expect(count()).toEqual({ pings: 1, completed: 1 });
  });

  it("does not end it again while the human types a draft", async () => {
    const { session, at, count } = await startedSession();
    at(10, stop);
    session.write("a draft");
    at(70, idlePrompt);
    expect(count()).toEqual({ pings: 1, completed: 1 });
  });

  it("ends a prompted turn that sent neither turn_start nor Stop", async () => {
    const { session, at, count } = await startedSession();
    at(10, stop);
    session.beginAgentTurn();
    at(70, idlePrompt);
    expect(count()).toEqual({ pings: 2, completed: 2 });
  });

  it("ends a turn whose Stop never arrived", async () => {
    const { session, at, count } = await startedSession();
    at(70, idlePrompt);
    expect(count()).toEqual({ pings: 1, completed: 1 });
    expect(session.toInfo().lastTurnEndedAt).toBe(T0 + 70_000);
  });

  it("ends work that resumed after the Stop without a turn_start", async () => {
    const { session, at, count } = await startedSession();
    at(10, stop);
    at(20, { kind: "progress", phase: "generating" });
    at(90, idlePrompt);
    expect(count()).toEqual({ pings: 2, completed: 2 });
    expect(session.toInfo().lastTurnEndedAt).toBe(T0 + 90_000);
  });

  it("still clears a tool failure reported after the turn ended", async () => {
    const { session, at } = await startedSession();
    at(10, stop);
    at(20, { kind: "tool_failure", tool: "Bash", error: "exit 1" });
    at(70, idlePrompt);
    expect(session.toInfo()).toMatchObject({ errorState: "idle", errorDetail: null });
  });

  it("drops the pending notice of a tool failure it clears", async () => {
    const { session, at, events } = await startedSession();
    at(10, stop);
    vi.setSystemTime(T0 + 69_500);
    session.emitHookEvent({ kind: "tool_failure", tool: "Bash", error: "exit 1" });
    at(70, idlePrompt);
    expect(events.filter((e) => e.payload.signal === "toolFailure")).toEqual([]);
  });

  it("still pings for the next turn", async () => {
    const { at, count } = await startedSession();
    at(10, stop);
    at(70, idlePrompt);
    at(80, { kind: "turn_start" });
    at(90, stop);
    expect(count()).toEqual({ pings: 2, completed: 2 });
  });
});

// The cwd_changed handler also learns Claude's own conversation id, which a
// restore after a host reboot resumes (`claude --resume <id>`).
describe("the cwd_changed handler — the agent's conversation id", () => {
  function runCwdChanged(message: HookMessage, agentSessionId: string | null = null) {
    const ctx = {
      liveCwd: null as string | null,
      agentTranscriptPath: null as string | null,
      agentSessionId,
      emitEvent: vi.fn(),
      markStateDirty: vi.fn(),
    };
    HOOK_HANDLERS.get("cwd_changed")!(ctx as unknown as SessionHookContext, message);
    return ctx;
  }

  it("records the id the message carries", () => {
    const ctx = runCwdChanged({ kind: "cwd_changed", cwd: "/w", sessionId: "conv-1" });
    expect(ctx.agentSessionId).toBe("conv-1");
  });

  it("ignores an id that would reach a CLI's argv as an option", () => {
    const ctx = runCwdChanged({ kind: "cwd_changed", cwd: "/w", sessionId: "--dangerous" }, "ok");
    expect(ctx.agentSessionId).toBe("ok");
  });

  it("keeps the id it already has when the message carries none", () => {
    const ctx = runCwdChanged({ kind: "cwd_changed", cwd: "/w" }, "conv-0");
    expect(ctx.agentSessionId).toBe("conv-0");
  });
});

describe("the cwd_changed handler — flushing a changed conversation id", () => {
  it("marks state dirty when the id changes at an unchanged cwd (/clear, /resume)", () => {
    const ctx = {
      liveCwd: "/w",
      agentTranscriptPath: null,
      agentSessionId: "old",
      emitEvent: vi.fn(),
      markStateDirty: vi.fn(),
    };
    HOOK_HANDLERS.get("cwd_changed")!(ctx as unknown as SessionHookContext, {
      kind: "cwd_changed",
      cwd: "/w",
      sessionId: "new",
    });
    expect(ctx.agentSessionId).toBe("new");
    expect(ctx.markStateDirty).toHaveBeenCalledOnce();
  });
});

describe("the agent_session handler — an id that would reach a CLI's argv as an option", () => {
  it("records a normal id and ignores one starting with a dash", () => {
    const ctx = { agentSessionId: null as string | null, markStateDirty: vi.fn() };
    const handler = HOOK_HANDLERS.get("agent_session")!;
    handler(ctx as unknown as SessionHookContext, { kind: "agent_session", sessionId: "ses_1" });
    expect(ctx.agentSessionId).toBe("ses_1");
    handler(ctx as unknown as SessionHookContext, { kind: "agent_session", sessionId: "--x" });
    handler(ctx as unknown as SessionHookContext, { kind: "agent_session", sessionId: "ses_1" });
    expect(ctx.agentSessionId).toBe("ses_1");
    // Only the change is flushed: Codex reports its id with no event behind it.
    expect(ctx.markStateDirty).toHaveBeenCalledOnce();
  });
});

// Issue #4399 — opencode's unclassified failure is flagged apart from the
// detail, so the status keeps showing the error's own message.
describe("an unclassified opencode failure (issue #4399)", () => {
  let fixture: ReturnType<typeof createPtyManagerFixture>;

  beforeEach(() => {
    resetPtyManagerMocks();
    fixture = createPtyManagerFixture(PtyManager);
  });
  afterEach(async () => {
    await destroyPtyManagerFixture(fixture);
  });

  async function failedSession() {
    const { mapOpenCodeEvent } = MullionHookEmitterDefault as typeof MullionHookEmitterDefault & {
      mapOpenCodeEvent: (event: unknown) => HookMessage[] | null;
    };
    const [message] = mapOpenCodeEvent({
      type: "session.execution.failed",
      data: { error: { type: "unknown", message: "socket hang up" } },
    })!;
    const session = await spawnSession(fixture.manager);
    session.emitHookEvent(message);
    return session;
  }

  it("is transient, with the message as the status detail", async () => {
    const info = (await failedSession()).toInfo();

    expect(info.errorTransient).toBe(true);
    expect(deriveSessionStatus({ dbStatus: "active", info })).toMatchObject({
      status: "api_error",
      detail: "socket hang up",
    });
  });

  it.each([
    ["the next turn", { kind: "turn_start" }],
    ["a tool failure", { kind: "tool_failure", tool: "shell", error: "exit 1" }],
    ["a classified failure", { kind: "stop_failure", error: "no", errorType: "provider.auth" }],
  ] as const)("loses the flag on %s", async (_name, next) => {
    const session = await failedSession();
    session.emitHookEvent(next);
    expect(session.toInfo().errorTransient).toBe(false);
  });
});

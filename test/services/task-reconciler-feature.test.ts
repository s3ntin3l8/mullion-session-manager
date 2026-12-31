// Reconciler ticks for a feature build's orchestrator (#4620,
// task-feature-worker.ts): what each ended turn leads to, restarts, and rate
// limits. The routes it declares with are in test/routes/task-feature.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";

const { mockPrompt, mockReset, mockNotify } = vi.hoisted(() => ({
  mockPrompt: vi.fn(),
  mockReset: vi.fn(),
  mockNotify: vi.fn(),
}));

vi.mock("../../src/services/push-delivery.js", async (io) => ({
  ...(await h.mockPushDeliveryFactory(io)),
  notifyTaskNeedsAttention: mockNotify,
}));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", async (io) => ({
  ...(await h.mockTaskReseedFactory(io)),
  promptLiveTaskWorker: mockPrompt,
}));
vi.mock("../../src/services/rate-limit-reset.js", async (io) => ({
  ...(await io<object>()),
  readSessionRateLimitReset: mockReset,
}));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const {
  FEATURE_IDLE_CONFIRM_MS,
  FEATURE_UNTYPABLE_MS,
  resetFeatureWorkerStateForTests,
  recordFeatureStop,
} = await import("../../src/services/task-feature-worker.js");
const { sessions, sessionMessages } = await import("../../src/db/schema.js");

const START = Date.parse("2026-12-24T10:00:00Z");
const MINUTE = 60_000;

/** What each session reports, by id; the worker's is `worker`. */
let worker: Record<string, unknown> = {};
let children: Record<string, Record<string, unknown>> = {};
let workerId = 0;

const finished = () => ({ lastTurnEndedAt: Date.now(), workFinishedAt: Date.now() });
const working = { activity: "working", lastTurnEndedAt: null, workFinishedAt: null };
const failed = (errorDetail = "rate_limit") => ({
  errorState: "api_error",
  errorDetail,
  errorAt: Date.now(),
  lastTurnEndedAt: null,
  workFinishedAt: null,
});

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

function mockSessions(app: TestApp) {
  vi.spyOn(app.pty, "get").mockImplementation(
    (id: string) =>
      ({
        toInfo: () => h.fakeInfo(Number(id) === workerId ? worker : (children[id] ?? {})),
      }) as never,
  );
}

async function setup() {
  const app = await h.openApp();
  vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
  const ids = await h.createSessionAndTaskWithBase(app, "in_progress");
  workerId = ids.sessionId;
  mockSessions(app);
  await h.setTask(app, ids.taskId, { featureMode: true });
  return { app, ...ids };
}

async function addChild(app: TestApp, info: Record<string, unknown>) {
  const [parent] = app.db.select().from(sessions).where(eq(sessions.id, workerId)).all();
  const res = await app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: { projectId: parent.projectId, command: "bash", parentSessionId: workerId },
  });
  const id = res.json().id as number;
  children[String(id)] = info;
  return id;
}

async function tick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return h.getTask(app, taskId);
}

/** A tick, the confirm delay, and the tick that acts on "nothing declared". */
async function settle(app: TestApp, taskId: number) {
  await tick(app, taskId);
  advance(FEATURE_IDLE_CONFIRM_MS);
  return tick(app, taskId);
}

describe("reconcileTasks — feature builds (#4620)", () => {
  h.setupReconcilerTestLifecycle("task-reconciler-feature");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    resetFeatureWorkerStateForTests();
    mockPrompt.mockReset();
    mockPrompt.mockResolvedValue("typed");
    mockReset.mockReset();
    mockReset.mockResolvedValue({ reset: null, failure: null, expired: false });
    mockNotify.mockReset();
    mockNotify.mockResolvedValue(undefined);
    h.reconcilerMocks.mockResolveHostGitStatus.mockResolvedValue(h.gitStatus("abcdef1", true, []));
    worker = {};
    children = {};
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("hands off to review once done was declared", async () => {
    const { app, taskId } = await setup();
    await h.setTask(app, taskId, { featureDoneAt: new Date() });
    worker = finished();
    const row = await tick(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.featureDoneAt).toBeNull();
  });

  it("ignores a done from an earlier round", async () => {
    const { app, taskId } = await setup();
    await h.setTask(app, taskId, { featureDoneAt: new Date(START - MINUTE) });
    worker = finished();
    expect((await tick(app, taskId)).status).toBe("in_progress");
  });

  it("never counts a turn that ended on an API error as done", async () => {
    const { app, taskId } = await setup();
    await h.setTask(app, taskId, { featureDoneAt: new Date() });
    worker = failed("authentication_failed");
    const row = await tick(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.featureDoneAt).toBeNull();
  });

  it("waits for a person after a stop", async () => {
    const { app, taskId } = await setup();
    const row0 = await h.getTask(app, taskId);
    expect(await recordFeatureStop(app, row0, "plan", "read the plan")).toBe(true);
    worker = finished();
    advance(MINUTE);
    const row = await settle(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.needsHumanReason).toBe("feature-stop");
    expect(row.featureStopKind).toBe("plan");
    expect(row.featureStopNote).toBe("read the plan");
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it("clears the stop when a person types into the session", async () => {
    const { app, taskId } = await setup();
    await recordFeatureStop(app, await h.getTask(app, taskId), "question", "which one?");
    advance(MINUTE);
    worker = { lastGenuineUserInputAt: Date.now(), workFinishedAt: null };
    expect((await tick(app, taskId)).featureStopAt).not.toBeNull();
    worker = { lastSubmitAt: Date.now(), workFinishedAt: null };
    const row = await tick(app, taskId);
    expect(row.featureStopAt).toBeNull();
    expect(row.needsHumanReason).toBeNull();
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it("waits while a child works, and for a while after it finishes", async () => {
    const { app, taskId } = await setup();
    const child = await addChild(app, working);
    worker = finished();
    expect((await settle(app, taskId)).status).toBe("in_progress");
    expect(mockPrompt).not.toHaveBeenCalled();

    // Finishing at the moment of the sweep: no nudge and no handoff yet.
    children[String(child)] = finished();
    expect((await tick(app, taskId)).status).toBe("in_progress");
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it("waits while a child's news is still queued for the orchestrator", async () => {
    const { app, taskId } = await setup();
    app.db
      .insert(sessionMessages)
      .values({
        id: "wake",
        source: "system",
        targetSessionId: workerId,
        text: "Child finished",
        status: "queued",
        createdAt: Date.now(),
        expiresAt: Date.now() + 60 * MINUTE,
      })
      .run();
    worker = finished();
    await settle(app, taskId);
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it("nudges an undeclared turn end twice, then stops for a person", async () => {
    const { app, taskId } = await setup();
    // A child quiet behind a background job holds this off, up to its limit.
    const job = { attention: true, attentionKind: "silence" };
    await addChild(app, { ...finished(), ...job, outstandingBackgroundTasks: [{ type: "shell" }] });
    worker = finished();
    expect((await settle(app, taskId)).featureStopAt).toBeNull();
    expect(mockPrompt).not.toHaveBeenCalled();
    advance(45 * MINUTE);
    worker = finished();
    for (const sent of [1, 2]) {
      const row = await settle(app, taskId);
      expect(mockPrompt).toHaveBeenCalledTimes(sent);
      expect(row.nudgeCount).toBe(sent);
      // The same ended turn is not answered twice.
      await settle(app, taskId);
      expect(mockPrompt).toHaveBeenCalledTimes(sent);
      advance(MINUTE);
      worker = finished();
    }
    expect(mockPrompt.mock.calls[0][2]).toContain("mullion task done");
    const row = await settle(app, taskId);
    expect(mockPrompt).toHaveBeenCalledTimes(2);
    expect(row.status).toBe("in_progress");
    expect(row.needsHumanReason).toBe("feature-stop");
    expect(row.featureStopKind).toBe("question");
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });

  it("prompts a rate-limited orchestrator once after the reset and keeps its children", async () => {
    const { app, taskId } = await setup();
    const child = await addChild(app, working);
    const reset = new Date(START + 60 * MINUTE);
    mockReset.mockImplementation(async () => ({
      reset: Date.now() < reset.getTime() ? reset : null,
    }));
    worker = failed();
    let row = await tick(app, taskId);
    expect(row.featureLimitUntil).toEqual(reset);
    expect(row.status).toBe("in_progress");

    advance(59 * MINUTE);
    await tick(app, taskId);
    expect(mockPrompt).not.toHaveBeenCalled();
    advance(MINUTE);
    row = await tick(app, taskId);
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(row.featureLimitUntil).toBeNull();
    // The session still reports the same failure.
    advance(MINUTE);
    await settle(app, taskId);
    expect(mockPrompt).toHaveBeenCalledTimes(1);

    expect(app.pty.terminate).not.toHaveBeenCalled();
    const [childRow] = app.db.select().from(sessions).where(eq(sessions.id, child)).all();
    expect(childRow.status).toBe("active");
  });

  it("prompts after the grace period when no reset is known", async () => {
    const { app, taskId } = await setup();
    worker = failed();
    const row = await tick(app, taskId);
    const wait = row.featureLimitUntil!.getTime() - Date.now();
    expect(wait).toBeGreaterThan(0);
    advance(wait);
    await tick(app, taskId);
    expect(mockPrompt).toHaveBeenCalledTimes(1);
  });

  it("does not prompt when the orchestrator carried on by itself", async () => {
    const { app, taskId } = await setup();
    await addChild(app, working);
    worker = failed();
    await tick(app, taskId);
    advance(2 * MINUTE);
    worker = finished();
    const row = await tick(app, taskId);
    expect(row.featureLimitUntil).toBeNull();
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it("does not count time waiting for a person or a rate limit", async () => {
    const { app, taskId } = await setup();
    await recordFeatureStop(app, await h.getTask(app, taskId), "preview", "look");
    worker = finished();
    await tick(app, taskId);
    const before = (await h.getTask(app, taskId)).budgetUsedMs;
    advance(MINUTE);
    expect((await tick(app, taskId)).budgetUsedMs).toBe(before);
  });

  it("has its own budget, and is not failed for it or as stalled while waiting", async () => {
    const { app, taskId } = await setup();
    await addChild(app, working);
    worker = { lastTurnEndedAt: null, workFinishedAt: null, lastActivityAt: Date.now() };
    advance(90 * MINUTE);
    expect((await tick(app, taskId)).status).toBe("in_progress");
    expect(mockPrompt).not.toHaveBeenCalled();
    worker = finished();
    await h.setTask(app, taskId, { budgetUsedMs: 23 * 60 * MINUTE });
    expect((await tick(app, taskId)).status).toBe("in_progress");
    await h.setTask(app, taskId, { budgetUsedMs: 25 * 60 * MINUTE, featureStopAt: new Date() });
    expect((await tick(app, taskId)).status).toBe("in_progress");
    await h.setTask(app, taskId, { featureStopAt: null });
    const row = await tick(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("budget exceeded after 1440 minutes");
  });

  it.each(["stop", "children", "limit"])("continues a wait on %s after a restart", async (kind) => {
    const first = await setup();
    const child = kind === "children" ? await addChild(first.app, working) : null;
    if (kind === "stop") {
      await recordFeatureStop(
        first.app,
        await h.getTask(first.app, first.taskId),
        "plan",
        "read it",
      );
    }
    worker = kind === "limit" ? failed() : finished();
    const before = await tick(first.app, first.taskId);
    await first.app.close();

    const app = await h.openApp();
    resetFeatureWorkerStateForTests();
    mockSessions(app);
    // The restarted process has no error state for the session.
    if (kind === "limit") worker = {};
    const row = await settle(app, first.taskId);
    expect(row.status).toBe("in_progress");
    expect(row.featureStopAt).toEqual(before.featureStopAt);
    expect(row.featureLimitUntil).toEqual(before.featureLimitUntil);
    expect(mockPrompt).not.toHaveBeenCalled();
    if (child !== null) expect(children[String(child)]).toBe(working);
    if (kind === "limit") {
      advance(row.featureLimitUntil!.getTime() - Date.now());
      await tick(app, first.taskId);
      expect(mockPrompt).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["nudge", "limit"])("asks a person when the %s cannot be typed", async (kind) => {
    const { app, taskId } = await setup();
    mockPrompt.mockResolvedValue("declined");
    worker = kind === "limit" ? failed() : finished();
    await tick(app, taskId);
    advance(FEATURE_IDLE_CONFIRM_MS);
    expect((await tick(app, taskId)).featureStopAt).toBeNull();
    advance(2 * FEATURE_UNTYPABLE_MS);
    expect((await tick(app, taskId)).needsHumanReason).toBe("feature-stop");
  });

  it.each(["nudge", "limit"])("asks a person at once when the %s is unsupported", async (kind) => {
    const { app, taskId } = await setup();
    mockPrompt.mockResolvedValue("unsupported");
    worker = kind === "limit" ? failed() : finished();
    const first = await tick(app, taskId);
    // The first prompt, well short of FEATURE_UNTYPABLE_MS.
    advance(
      kind === "limit"
        ? first.featureLimitUntil!.getTime() - Date.now() + 1
        : FEATURE_IDLE_CONFIRM_MS,
    );
    expect((await tick(app, taskId)).needsHumanReason).toBe("feature-stop");
    expect(mockPrompt).toHaveBeenCalledTimes(1);
  });

  it("does not hand off a done build whose child works again", async () => {
    const { app, taskId } = await setup();
    await addChild(app, working);
    await h.setTask(app, taskId, { featureDoneAt: new Date() });
    worker = finished();
    expect((await tick(app, taskId)).status).toBe("in_progress");
  });

  it("clears the waits when the task leaves in_progress", async () => {
    const { app, taskId } = await setup();
    await recordFeatureStop(app, await h.getTask(app, taskId), "plan", "read it");
    await h.setTask(app, taskId, { status: "failed" });
    const row = await h.getTask(app, taskId);
    expect(row.featureStopAt).toBeNull();
    expect(row.featureStopKind).toBeNull();
    expect(row.needsHumanReason).toBeNull();
  });
});

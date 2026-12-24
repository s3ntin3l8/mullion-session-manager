// A worker that lost its connection to the model provider is continued through
// the reconciler tick (task-connection-lost.ts, #4360).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";

const { mockPrompt } = vi.hoisted(() => ({ mockPrompt: vi.fn() }));

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", async (io) => ({
  ...(await h.mockTaskReseedFactory(io)),
  promptLiveTaskWorker: mockPrompt,
}));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { handleLostConnection, isTransientApiError } =
  await import("../../src/services/task-connection-lost.js");
const { mapClaudeCodeStopFailure } = await import("../../src/hooks/forwarder-core.mjs");

const { mockResolveHostGitStatus, mockCommitHostWipChanges } = h.reconcilerMocks;

const START = Date.parse("2026-12-24T10:00:00Z");
const SECOND = 1000;

/** What the worker session reports; tests change it as the turn goes on. */
let session: Record<string, unknown> = {};

const failed = (errorDetail = "server_error") => ({
  errorState: "api_error",
  errorDetail,
  errorAt: Date.now(),
  lastTurnEndedAt: null,
});
/** Typing starts a turn, which clears the error. */
const running = { errorState: "idle", errorAt: null, agentTurnInFlight: true };

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

async function setup(git: unknown = h.gitStatus("0000000", false, [{ path: "x" }])) {
  const app = await h.openApp();
  vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
  h.mockSessionInfo(app, () => session);
  mockResolveHostGitStatus.mockResolvedValue(git);
  const ids = await h.createSessionAndTaskWithBase(app, "in_progress");
  return { app, ...ids };
}

async function tick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return h.getTask(app, taskId);
}

/** A failed turn, the wait, and the tick that types the continuation. */
async function failAndContinue(app: TestApp, taskId: number, delayMs: number) {
  session = failed();
  await tick(app, taskId);
  const before = mockPrompt.mock.calls.length;
  advance(delayMs - SECOND);
  await tick(app, taskId);
  expect(mockPrompt).toHaveBeenCalledTimes(before);
  advance(SECOND);
  const row = await tick(app, taskId);
  expect(mockPrompt).toHaveBeenCalledTimes(before + 1);
  session = running;
  await tick(app, taskId);
  return row;
}

describe("reconcileTasks — lost connection to the model (#4360)", () => {
  h.setupReconcilerTestLifecycle("task-reconciler-connection-lost");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    mockPrompt.mockReset();
    mockPrompt.mockResolvedValue("typed");
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: true } });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("types one message after 30 seconds and keeps the task in progress", async () => {
    const { app, taskId } = await setup();
    const row = await failAndContinue(app, taskId, 30 * SECOND);
    expect(row.status).toBe("in_progress");
    expect(row.connectionRetryCount).toBe(1);
    expect(mockPrompt.mock.calls[0][2]).toContain("continue where you stopped");
    expect(mockCommitHostWipChanges).not.toHaveBeenCalled();
  });

  it("waits 30s, 2m and 5m, then fails the fourth with the saved work named", async () => {
    const { app, taskId } = await setup();
    for (const delay of [30, 120, 300]) await failAndContinue(app, taskId, delay * SECOND);
    session = failed();
    const row = await tick(app, taskId);
    expect(mockPrompt).toHaveBeenCalledTimes(3);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toBe(
      "lost the connection to the model provider (server_error) after 3 attempts to continue" +
        " — the work so far is saved on the branch, Retry continues it",
    );
  });

  it("does not mention saved work when no WIP commit was made", async () => {
    const { app, taskId } = await setup();
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });
    mockPrompt.mockResolvedValue("declined");
    session = failed("overloaded");
    await tick(app, taskId);
    advance(30 * SECOND);
    const row = await tick(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toBe(
      "lost the connection to the model provider (overloaded) after 0 attempts to continue",
    );
  });

  it("starts the count over after a normal turn end and leaves nudgeCount alone", async () => {
    const { app, taskId } = await setup(h.gitStatus("abcdef1", false, [{ path: "x" }]));
    await failAndContinue(app, taskId, 30 * SECOND);
    advance(SECOND);
    // Ends normally, but a background agent keeps the task from moving on.
    session = { lastTurnEndedAt: Date.now(), subagentCount: 1, workFinishedAt: null };
    const row = await tick(app, taskId);
    expect(row.connectionRetryCount).toBe(0);
    expect(row.nudgeCount).toBe(0);
    await failAndContinue(app, taskId, 30 * SECOND);
    expect((await h.getTask(app, taskId)).nudgeCount).toBe(0);
  });

  it("does not hand committed work to review while attempts remain", async () => {
    const { app, taskId } = await setup(h.gitStatus("abcdef1", true));
    session = failed();
    expect((await tick(app, taskId)).status).toBe("in_progress");
    advance(30 * SECOND);
    expect((await tick(app, taskId)).status).toBe("in_progress");
    expect(mockPrompt).toHaveBeenCalledTimes(1);
  });

  it("leaves it to the gate when the session cannot be typed into", async () => {
    const { app, taskId } = await setup(h.gitStatus("abcdef1", true));
    mockPrompt.mockResolvedValue("unreachable");
    session = failed();
    await tick(app, taskId);
    advance(30 * SECOND);
    expect((await tick(app, taskId)).status).toBe("reviewing");
  });

  it("types nothing when the CLI carried on by itself", async () => {
    const { app, taskId } = await setup();
    session = failed();
    await tick(app, taskId);
    session = { activity: "working" };
    advance(30 * SECOND);
    expect((await tick(app, taskId)).status).toBe("in_progress");
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  // A hook clears the error long before any output counts as "working".
  it("types nothing when only a hook showed the CLI carrying on", async () => {
    const { app, taskId } = await setup();
    session = failed();
    await tick(app, taskId);
    advance(SECOND);
    session = { turnResumedAt: Date.now() };
    advance(30 * SECOND);
    expect((await tick(app, taskId)).status).toBe("in_progress");
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it("still sends the attempt after the session's error state is cleared", async () => {
    const { app, taskId } = await setup();
    session = failed();
    await tick(app, taskId);
    session = {};
    advance(30 * SECOND);
    await tick(app, taskId);
    expect(mockPrompt).toHaveBeenCalledTimes(1);
  });

  it("ignores a lost connection left over from an earlier round", async () => {
    const { app, taskId } = await setup();
    await h.setTask(app, taskId, {
      connectionLostAt: new Date(START - 60 * SECOND),
      connectionLostDetail: "server_error",
      connectionRetryPending: true,
    });
    session = { lastTurnEndedAt: Date.now() };
    expect((await tick(app, taskId)).failureReason).toContain("no commits");
  });

  it("continues a free-text failure the session flags transient", async () => {
    const { app, taskId } = await setup();
    session = { ...failed("socket hang up"), errorTransient: true };
    await tick(app, taskId);
    advance(30 * SECOND);
    const row = await tick(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.connectionLostDetail).toBe("socket hang up");
    expect(mockPrompt).toHaveBeenCalledTimes(1);
  });

  it.each([
    "authentication_failed",
    "billing_error",
    "provider.auth",
    "provider.no-route",
    "provider.invalid-request",
    // Free text with no `errorTransient` flag.
    "socket hang up",
  ])("fails %s without typing", async (detail) => {
    const { app, taskId } = await setup();
    session = { ...failed(detail), lastTurnEndedAt: Date.now() };
    const row = await tick(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("no commits");
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it("neither repeats nor resets an attempt across a restart", async () => {
    const first = await setup();
    await failAndContinue(first.app, first.taskId, 30 * SECOND);
    session = failed();
    await tick(first.app, first.taskId);
    await first.app.close();

    const app = await h.openApp();
    // The restarted process has no error state for the session.
    session = {};
    h.mockSessionInfo(app, () => session);
    expect((await tick(app, first.taskId)).connectionRetryCount).toBe(1);
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    advance(120 * SECOND);
    expect((await tick(app, first.taskId)).connectionRetryCount).toBe(2);
    await tick(app, first.taskId);
    expect(mockPrompt).toHaveBeenCalledTimes(2);
  });

  it("sends one attempt when two ticks overlap", async () => {
    const { app, taskId } = await setup();
    session = failed();
    await tick(app, taskId);
    advance(30 * SECOND);
    await Promise.all([reconcileTasks(app), reconcileTasks(app)]);
    expect(mockPrompt).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Reject", { claimedAt: new Date(START + 10 * SECOND) }],
    ["Retry", { status: "claimed" as const, sessionId: null }],
    ["Cancel", { status: "cancelled" as const }],
  ])("stops after a %s during the wait", async (_name, change) => {
    const { app, taskId } = await setup();
    session = failed();
    await tick(app, taskId);
    await h.setTask(app, taskId, change);
    // A rejected worker's session has had the feedback typed into it.
    session = running;
    advance(30 * SECOND);
    await tick(app, taskId);
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it("claims nothing when a new spell started after the tick read the row", async () => {
    const { app, taskId } = await setup();
    session = failed();
    const stale = await tick(app, taskId);
    advance(30 * SECOND);
    // Inside the skew tolerance, so the old row's lost connection still passes.
    await h.setTask(app, taskId, { claimedAt: new Date(stale.claimedAt!.getTime() + SECOND) });
    const info = session as unknown as Parameters<typeof handleLostConnection>[2];
    expect(await handleLostConnection(app, stale, info, "idle", new Date())).toBe("hold");
    expect(mockPrompt).not.toHaveBeenCalled();
    expect((await h.getTask(app, taskId)).connectionRetryCount).toBe(0);
  });
});

describe("isTransientApiError", () => {
  it.each([
    // Claude Code
    ["server_error", true],
    ["overloaded", true],
    ["unknown", true],
    ["authentication_failed", false],
    ["oauth_org_not_allowed", false],
    ["billing_error", false],
    ["invalid_request", false],
    ["model_not_found", false],
    ["max_output_tokens", false],
    ["rate_limit", false],
    // opencode
    ["provider.error", true],
    ["provider.unknown", true],
    ["provider.auth", false],
    ["provider.no-route", false],
    ["provider.content-filter", false],
    ["provider.invalid-request", false],
    ["provider.invalid-output", false],
    ["aborted", false],
    // agy's free text
    ["UNAVAILABLE (code 503): try again", true],
    ["INTERNAL (code 500): boom", true],
    ["DEADLINE_EXCEEDED (code 504): slow", true],
    ["PERMISSION_DENIED (code 403): no", false],
    ["Model unavailable: nope", false],
    [null, false],
  ])("%s -> %s", (detail, transient) => {
    expect(isTransientApiError(detail)).toBe(transient);
  });

  it("labels Claude Code's failure even when it also sends free text", () => {
    expect(
      mapClaudeCodeStopFailure({ error: "server_error", error_details: "500 from upstream" }),
    ).toMatchObject({ errorType: "server_error" });
  });
});

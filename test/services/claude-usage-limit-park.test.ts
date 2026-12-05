// #3806 — a Claude Code hard-limit StopFailure carries the reset in
// `errorDetails`; the reconciler must park the task until that reset exactly
// as it does for Codex and agy, rather than advancing it to review.
import { describe, expect, it, vi } from "vitest";
import {
  reconcilerMocks,
  mockPushDeliveryFactory,
  mockHermesIntegrationFactory,
  mockHermesTaskReviewFactory,
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  mockTaskReseedFactory,
  mockHostGitFactory,
  mockGitWorktreeFactory,
  mockGithubIntegrationFactory,
  mockGithubWriteFactory,
  mockGithubFactory,
  setupReconcilerTestLifecycle,
  getTask,
  createSessionAndTaskWithBase,
  gitStatus,
  openApp,
  setTask,
  mockSessionInfo,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { sessionEvents, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const { mockResolveHostGitStatus } = reconcilerMocks;

const CLAUDE_LIMIT = "You've hit your 5-hour limit · resets 1:40pm (Europe/Berlin)";

describe("reconcileTasks — a Claude Code reset parks the worker (#3806)", () => {
  setupReconcilerTestLifecycle("claude-usage-limit-park");

  async function inGraceClaudeTask() {
    const app = await openApp();
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { rateLimitGraceMinutes: 5 } },
    });
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    const { taskId, sessionId } = await createSessionAndTaskWithBase(app, "in_progress");
    // The durable anchor a stop_failure captured on an earlier tick. The
    // session itself derives idle (a TTL-cleared stop_failure), which is the
    // in-grace branch that calls the park.
    await setTask(app, taskId, { lastRateLimitAt: new Date() });
    app.db.update(sessions).set({ command: "claude" }).where(eq(sessions.id, sessionId)).run();
    mockSessionInfo(app);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("0000000", false, [{ path: "x" }]));
    return { app, taskId, sessionId };
  }

  function stopFailure(
    app: TestApp,
    sessionId: number,
    seq: number,
    ts: number,
    error: string,
    errorDetails: string,
  ) {
    const payload = JSON.stringify({ error, errorDetails });
    app.db
      .insert(sessionEvents)
      .values({ sessionId, seq, kind: "stop_failure", ts, payload })
      .run();
  }

  it("parks an idle in-grace worker until the reset in errorDetails", async () => {
    const { app, taskId, sessionId } = await inGraceClaudeTask();
    // The live payload: the classification token in `error`, the human
    // sentence with the reset in `errorDetails`.
    stopFailure(app, sessionId, 1, Date.now(), "rate_limit", CLAUDE_LIMIT);

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("ready");
    expect(row.rateLimitMessage).toBe(CLAUDE_LIMIT);
    expect(row.rateLimitUntil).not.toBeNull();
    expect(row.rateLimitUntil!.getTime()).toBeGreaterThan(Date.now());
    const session = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    expect(session?.status).toBe("killed");
  });

  it("keeps the hard limit's park time when a newer soft-limit event states no reset", async () => {
    const { app, taskId, sessionId } = await inGraceClaudeTask();

    // A whole-minute event time with a reset 20 minutes on: parsed against the
    // event's own timestamp, that is the exact instant the task must park to.
    const eventAt = Math.floor((Date.now() - 60_000) / 60_000) * 60_000;
    const reset = new Date(eventAt + 20 * 60_000);
    const clock = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    })
      .format(reset)
      .replace(/\s+/g, "")
      .toLowerCase();
    const hardLimit = `You've hit your 5-hour limit · resets ${clock} (UTC)`;
    const softSentence =
      "Usage limit reached; a short grace allowance remains, then this turn is cut off without warning.";

    // The hard event first, so the soft-limit sweep's synthesized reset-less
    // event lands under a NEWER id and would be the newest row.
    stopFailure(app, sessionId, 1, eventAt, "rate_limit", hardLimit);
    stopFailure(app, sessionId, 2, Date.now(), softSentence, softSentence);

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("ready");
    expect(row.rateLimitMessage).toBe(hardLimit);
    expect(row.rateLimitUntil?.getTime()).toBe(reset.getTime());
  });
});

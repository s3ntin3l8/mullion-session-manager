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
  fakeInfo,
  getTask,
  createSessionAndTaskWithBase,
  gitStatus,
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

const { buildApp } = await import("../../src/app.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { tasks, sessionEvents, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const { mockResolveHostGitStatus } = reconcilerMocks;

const CLAUDE_LIMIT = "You've hit your 5-hour limit · resets 1:40pm (Europe/Berlin)";

describe("reconcileTasks — a Claude Code reset parks the worker (#3806)", () => {
  setupReconcilerTestLifecycle("claude-usage-limit-park");

  it("parks an idle in-grace worker until the reset in errorDetails", async () => {
    const app = await buildApp();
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
    app.db.update(tasks).set({ lastRateLimitAt: new Date() }).where(eq(tasks.id, taskId)).run();
    const errorAt = Date.now();
    app.db
      .insert(sessionEvents)
      .values({
        sessionId,
        seq: 1,
        kind: "stop_failure",
        ts: errorAt,
        // The live payload: the classification token in `error`, the human
        // sentence with the reset in `errorDetails`.
        payload: JSON.stringify({ error: "rate_limit", errorDetails: CLAUDE_LIMIT }),
      })
      .run();
    app.db.update(sessions).set({ command: "claude" }).where(eq(sessions.id, sessionId)).run();
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => fakeInfo(),
    } as never);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("0000000", false, [{ path: "x" }]));

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("ready");
    expect(row.rateLimitMessage).toBe(CLAUDE_LIMIT);
    expect(row.rateLimitUntil).not.toBeNull();
    expect(row.rateLimitUntil!.getTime()).toBeGreaterThan(Date.now());
    const session = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    expect(session?.status).toBe("killed");

    await app.close();
  });

  it("keeps the hard limit's park time when a newer soft-limit event states no reset", async () => {
    const app = await buildApp();
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { rateLimitGraceMinutes: 5 } },
    });
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    const { taskId, sessionId } = await createSessionAndTaskWithBase(app, "in_progress");
    app.db.update(tasks).set({ lastRateLimitAt: new Date() }).where(eq(tasks.id, taskId)).run();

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
    app.db
      .insert(sessionEvents)
      .values({
        sessionId,
        seq: 1,
        kind: "stop_failure",
        ts: eventAt,
        payload: JSON.stringify({ error: "rate_limit", errorDetails: hardLimit }),
      })
      .run();
    app.db
      .insert(sessionEvents)
      .values({
        sessionId,
        seq: 2,
        kind: "stop_failure",
        ts: Date.now(),
        payload: JSON.stringify({ error: softSentence, errorDetails: softSentence }),
      })
      .run();
    app.db.update(sessions).set({ command: "claude" }).where(eq(sessions.id, sessionId)).run();
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => fakeInfo(),
    } as never);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("0000000", false, [{ path: "x" }]));

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("ready");
    expect(row.rateLimitMessage).toBe(hardLimit);
    expect(row.rateLimitUntil?.getTime()).toBe(reset.getTime());

    await app.close();
  });
});

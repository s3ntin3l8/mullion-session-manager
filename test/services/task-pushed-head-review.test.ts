import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import type * as TaskPromote from "../../src/services/task-promote.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// #4631 — what `task-push` does to the verdict on the head before the push.
// Driven through the route, in an app of its own: the rate limit is per app.
const mockOpenDraftPRForTask = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/task-promote.js", async (importOriginal) => {
  const actual = await importOriginal<typeof TaskPromote>();
  return { ...actual, openDraftPRForTask: mockOpenDraftPRForTask };
});

const tmpDb = path.join(os.tmpdir(), `task-pushed-head-review-test-${process.pid}.db`);
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { sessions, tasks } = await import("../../src/db/schema.js");
const { recordTaskPush } = await import("../../src/services/task-push-record.js");
const { hasCurrentApproval } = await import("../../src/services/task-review-signals.js");

describe("POST /api/sessions/:id/task-push and the verdict (#4631)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-pushed-head-review-project-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "task-pushed-head-review", cwd },
    });
    projectId = res.json().id;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  // Braces: a function returned from a hook runs as its teardown.
  beforeEach(() => {
    mockOpenDraftPRForTask.mockReset();
  });

  const newSession = () =>
    app.db
      .insert(sessions)
      .values({ projectId, command: "bash", cwd: "/tmp", name: "s" } as never)
      .returning()
      .get().id;

  /** A reviewing task with an ingested approving verdict, pushed as `sha-old`. */
  function approved(over: Partial<typeof tasks.$inferInsert> = {}) {
    const sessionId = newSession();
    const reviewer = newSession();
    const task = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "t",
        status: "reviewing",
        reviewingAt: new Date(),
        prNumber: 9,
        sessionId,
        lastPushedHeadSha: "sha-old",
        lastPushedAt: new Date(),
        reviewSessionId: reviewer,
        reviewFindingsIngestedSessionId: reviewer,
        lastReviewVerdict: "approved",
        lastReviewVerdictAt: new Date(),
        approvalCarriedAt: new Date(),
        ...over,
      })
      .returning()
      .get();
    return { sessionId, task };
  }

  /** The gated push records the new head, then runs the caller's callback. */
  const pushRecords = (taskId: number, headSha: string | null) =>
    mockOpenDraftPRForTask.mockImplementation(async (...args: unknown[]) => {
      recordTaskPush(app, taskId, headSha);
      (args[5] as () => void)();
      return { ok: true, prUrl: "u", prNumber: 9 };
    });

  const push = (sessionId: number) =>
    app.inject({ method: "POST", url: `/api/sessions/${sessionId}/task-push` });
  const row = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  it.each([
    ["a new head", "sha-new"],
    ["a head the host did not report", null],
  ])("drops it after a push of %s", async (_title, headSha) => {
    const { sessionId, task } = approved();
    pushRecords(task.id, headSha);

    expect((await push(sessionId)).statusCode).toBe(200);

    const after = row(task.id);
    expect(after.reviewSessionId).toBeNull();
    expect(after.approvalCarriedAt).toBeNull();
    expect(hasCurrentApproval(after)).toBe(false);
  });

  it.each([
    ["an auto-rebase worker pushes", { rebaseSpawnHeadSha: "sha-old" }, "sha-rebased"],
    ["the push did not move the head", {}, "sha-old"],
  ])("keeps it when %s", async (_title, over, headSha) => {
    const { sessionId, task } = approved(over);
    pushRecords(task.id, headSha);

    expect((await push(sessionId)).statusCode).toBe(200);

    expect(hasCurrentApproval(row(task.id))).toBe(true);
    expect(row(task.id).approvalCarriedAt).not.toBeNull();
  });
});

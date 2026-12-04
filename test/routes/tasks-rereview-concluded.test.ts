import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  createTaskProject,
  createSessionId,
  insertTaskRow,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import { tasks } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

// POST /api/tasks/:id/re-review for a review that CONCLUDED (not just an
// inconclusive one). Split out of tasks.test.ts, which this repo's file-size
// ratchet won't let grow; the session spawn is faked the same way
// (node-pty / systemd-run). test/setup.ts gives the file its own database
// and HOME.
vi.mock("node-pty", () => mockNodePtyFactory());

vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

describe("POST /api/tasks/:id/re-review on a concluded review", () => {
  // A fresh app with one reviewing task whose review concluded with `verdict`.
  async function reviewingApp(verdict: string, rearmCount = 0) {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp", `rereview-${verdict}`);
    const reviewSessionId = await createSessionId(app, { projectId, command: "bash" });
    const task = await insertTaskRow(app, {
      projectId,
      title: "reviewed",
      status: "reviewing",
      lastReviewVerdict: verdict,
      lastReviewVerdictAt: new Date(),
      reviewSessionId,
      reviewFindingsIngestedSessionId: reviewSessionId,
      reviewSeedDelivered: true,
      inconclusiveReviewRearmCount: rearmCount,
    });
    return { app, task };
  }

  const reReview = (app: TestApp, id: number) => POST(app, `/api/tasks/${id}/re-review`);

  it.each(["changes-requested", "approved-with-suggestions", "clean"])(
    "re-arms a finished %s review without spending the inconclusive rearm count",
    async (verdict) => {
      const { app, task } = await reviewingApp(verdict);
      const res = await reReview(app, task.id);

      expect(res.statusCode).toBe(200);
      // Re-armed: the handles are cleared so a fresh review spawns. The old verdict
      // stays until the new review overwrites it — the follow-up round reads it.
      expect(res.json()).toMatchObject({
        status: "reviewing",
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        lastReviewVerdict: verdict,
        inconclusiveReviewRearmCount: 0,
      });
    },
  );

  it("resets the entry time, so a second re-review at the same head is a new Hermes dispatch", async () => {
    const { app, task } = await reviewingApp("changes-requested");
    const longAgo = new Date("2026-01-01T00:00:00Z");
    app.db.update(tasks).set({ reviewingAt: longAgo }).where(eq(tasks.id, task.id)).run();
    const res = await reReview(app, task.id);
    expect(res.statusCode).toBe(200);
    // reviewingAt is part of the dispatch's idempotency key (hermes-task-review.ts).
    expect(new Date(res.json().reviewingAt).getTime()).toBeGreaterThan(longAgo.getTime());
  });

  it("re-arms a finished external-reviewer run the same way", async () => {
    const { app, task } = await reviewingApp("changes-requested");
    app.db
      .update(tasks)
      .set({
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        reviewRunId: "run_1",
        reviewRunIngestedId: "run_1",
      })
      .where(eq(tasks.id, task.id))
      .run();
    const res = await reReview(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      reviewRunId: null,
      reviewRunIngestedId: null,
      lastReviewVerdict: "changes-requested",
      inconclusiveReviewRearmCount: 0,
    });
  });

  it("still counts a re-run of an inconclusive review against the rearm count", async () => {
    const { app, task } = await reviewingApp("inconclusive", 1);
    const res = await reReview(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().inconclusiveReviewRearmCount).toBe(2);
  });

  it("409s for a task with no finished review", async () => {
    const { app, task } = await reviewingApp("changes-requested");
    app.db.update(tasks).set({ lastReviewVerdict: null }).where(eq(tasks.id, task.id)).run();
    const res = await reReview(app, task.id);
    expect(res.statusCode).toBe(409);
  });
});

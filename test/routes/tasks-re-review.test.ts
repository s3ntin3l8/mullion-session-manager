import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createTaskProject,
  createSessionId,
  insertTaskRow,
  readTaskRow,
  readSessionRow,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import { tasks } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

// POST /api/tasks/:id/re-review for a review that CONCLUDED (not just an
// inconclusive one). Folded in from tasks-rereview-concluded.test.ts (#3734);
// it sits before the #1345 block because that block's lifecycle swaps the
// database out in its afterAll.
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

describe("POST /api/tasks/:id/re-review (#1345)", () => {
  setupTasksRouteTestLifecycle("tasks-re-review-route-test");

  async function createInconclusiveReviewingTask(
    app: TestApp,
    overrides: Partial<{
      lastReviewVerdict: string | null;
      status: "reviewing" | "in_progress" | "done" | "failed";
      inconclusiveReviewRearmCount: number;
      reviewSessionId: number | null;
      reviewFindingsIngestedSessionId: number | null;
    }> = {},
  ) {
    const projectId = await createTaskProject(app, "/tmp", `re-review-p-${Math.random()}`);
    const reviewSession =
      overrides.reviewSessionId === undefined
        ? await createSessionId(app, { projectId, command: "bash" })
        : overrides.reviewSessionId;
    const row = await insertTaskRow(app, {
      projectId,
      title: "stuck on inconclusive",
      status: overrides.status ?? "reviewing",
      // `?? "inconclusive"` would wrongly collapse an explicit
      // `lastReviewVerdict: null` override (the "never reviewed" test
      // below) back to the default — `??` can't distinguish "not
      // provided" from "provided as null".
      lastReviewVerdict:
        "lastReviewVerdict" in overrides ? overrides.lastReviewVerdict : "inconclusive",
      lastReviewVerdictAt: new Date(),
      reviewSessionId: reviewSession,
      reviewFindingsIngestedSessionId:
        "reviewFindingsIngestedSessionId" in overrides
          ? overrides.reviewFindingsIngestedSessionId
          : reviewSession,
      reviewSeedDelivered: true,
      inconclusiveReviewRearmCount: overrides.inconclusiveReviewRearmCount ?? 0,
    });
    return { task: row, projectId, reviewSessionId: reviewSession };
  }

  // A fresh app with one such task in it.
  async function inconclusiveApp(
    overrides: Parameters<typeof createInconclusiveReviewingTask>[1] = {},
  ) {
    const app = await buildTestApp();
    return { app, ...(await createInconclusiveReviewingTask(app, overrides)) };
  }

  const reReview = (app: TestApp, id: number) => POST(app, `/api/tasks/${id}/re-review`);

  it("re-arms a task stuck on inconclusive: nulls the review columns, kills the stale session, increments the rearm count", async () => {
    const { app, task, reviewSessionId } = await inconclusiveApp();

    const res = await reReview(app, task.id);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "reviewing",
      reviewSessionId: null,
      reviewFindingsIngestedSessionId: null,
      reviewSeedDelivered: null,
      reviewSpawnClaimedAt: null,
      inconclusiveReviewRearmCount: 1,
    });

    const sessionRow = await readSessionRow(app, reviewSessionId!);
    expect(sessionRow.status).toBe("killed");
  });

  // The one thing distinguishing this from the automatic sweep — a task
  // already at (or past) the sweep's own inconclusiveReviewRearmCount < 1
  // bound can still re-review here. A human explicitly choosing this is a
  // stronger signal than the automatic sweep's own conservative cap.
  it("has no inconclusiveReviewRearmCount upper bound — re-arms a task already at count 1", async () => {
    const { app, task } = await inconclusiveApp({
      inconclusiveReviewRearmCount: 1,
    });

    const res = await reReview(app, task.id);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ inconclusiveReviewRearmCount: 2 });
  });

  it("409s when the task's status isn't 'reviewing'", async () => {
    const { app, task } = await inconclusiveApp({ status: "in_progress" });

    const res = await reReview(app, task.id);

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('"in_progress"');
  });

  it("409s when the last review verdict is null — never actually reviewed", async () => {
    const { app, task } = await inconclusiveApp({ lastReviewVerdict: null });

    const res = await reReview(app, task.id);

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('"none"');
  });

  it("409s when there is no review session to re-arm", async () => {
    const { app, task } = await inconclusiveApp({ reviewSessionId: null });

    expect((await reReview(app, task.id)).statusCode).toBe(409);
  });

  // #2369 — a review by an external reviewer is a run, not a session: the
  // route has to re-arm it by the run columns, with no session to kill.
  describe("an external reviewer's run (#2369)", () => {
    const run = {
      reviewRunId: "run_stuck",
      reviewRunDispatchedAt: new Date(Date.now() - 2 * 60 * 60_000),
      reviewRunHeadSha: "sha-1",
      reviewRunIngestedId: "run_stuck",
    };

    async function inconclusiveRunApp(overrides: Partial<typeof tasks.$inferInsert> = {}) {
      const { app, task } = await inconclusiveApp({ reviewSessionId: null });
      app.db
        .update(tasks)
        .set({ ...run, ...overrides })
        .where(eq(tasks.id, task.id))
        .run();
      return { app, task };
    }

    it("re-arms a run stuck on inconclusive: clears every run column and counts the re-arm", async () => {
      const { app, task } = await inconclusiveRunApp();

      const res = await reReview(app, task.id);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        status: "reviewing",
        reviewRunId: null,
        reviewRunIngestedId: null,
        reviewRunDispatchedAt: null,
        inconclusiveReviewRearmCount: 1,
      });
      const row = await readTaskRow(app, task.id);
      expect(row.reviewRunHeadSha).toBeNull();
    });

    it("409s while the current run's verdict is not in yet, even though the verdict still reads inconclusive from before", async () => {
      const { app, task } = await inconclusiveRunApp({ reviewRunIngestedId: null });

      expect((await reReview(app, task.id)).statusCode).toBe(409);
      const row = await readTaskRow(app, task.id);
      expect(row.reviewRunId).toBe("run_stuck");
    });
  });

  // Hermes review finding — a prior re-review (this route, or the
  // automatic sweep) nulls reviewFindingsIngestedSessionId and kills the
  // stale session; the reconciler later spawns a FRESH review session
  // and sets reviewSessionId to it, but reviewFindingsIngestedSessionId
  // stays null until THAT session's own findings are ingested.
  // lastReviewVerdict, meanwhile, is left over from before and still
  // reads "inconclusive" the whole time. Without this route also
  // checking reviewFindingsIngestedSessionId (mirroring
  // reannounceInconclusiveReviewsAfterGrace's own isNotNull guard), a
  // second click during that window would pass every other check here
  // and kill a legitimately-running, not-yet-stalled review session.
  it("409s when reviewSessionId is fresh (not yet ingested) even though lastReviewVerdict still reads inconclusive from before", async () => {
    const { app, task, reviewSessionId } = await inconclusiveApp({
      reviewFindingsIngestedSessionId: null,
    });

    expect((await reReview(app, task.id)).statusCode).toBe(409);
    const sessionRow = await readSessionRow(app, reviewSessionId!);
    // The fresh session must survive — this is the whole point of the
    // guard.
    expect(sessionRow.status).not.toBe("killed");
  });

  it("404s for an unknown task id", async () => {
    const app = await buildTestApp();

    expect((await reReview(app, 999999)).statusCode).toBe(404);
  });

  // A single synchronous app.inject() call can't construct a TRUE race
  // (nothing else runs between this route's own read and its CAS write
  // within one request) — this instead proves the row already having
  // moved on by request time (a give-up/reject/approve, or the automatic
  // sweep, that landed before this request started) is caught, and no
  // session gets killed for a row this call doesn't own. The route's own
  // CAS write (task-reconciler.ts's reannounceInconclusiveReviewsAfterGrace
  // uses the identical shape) is the second, defense-in-depth layer for
  // the narrower window a genuine mid-request race would need — that
  // exact branch isn't independently exercised here, matching this
  // file's own existing reject/give-up tests, which don't test their own
  // analogous CAS-loss branch either.
  it("409s and does not kill the session when the review state already changed before this request", async () => {
    const { app, task, reviewSessionId } = await inconclusiveApp();
    // A give-up (or reject/approve) that already landed before this
    // request started.
    app.db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, task.id)).run();

    expect((await reReview(app, task.id)).statusCode).toBe(409);
    const sessionRow = await readSessionRow(app, reviewSessionId!);
    expect(sessionRow.status).not.toBe("killed");
  });

  // Same "escape hatch, not new autonomous work" carve-out as reject/
  // give-up — a human explicitly re-arming a stuck task must not be
  // blocked by a disabled install, or a disabled install would
  // permanently strand exactly the task this route exists to unstick.
  it("works even when Task Master is disabled", async () => {
    process.env.MULLION_TASK_MASTER_ENABLED = "false";
    try {
      const { app, task } = await inconclusiveApp();

      const res = await reReview(app, task.id);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ reviewSessionId: null });
    } finally {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    }
  });
});

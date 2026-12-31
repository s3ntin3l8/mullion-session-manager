// Issue #4239 — which `reviewing` tasks count toward `maxInReview`.
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const { buildApp } = await import("../../src/app.js");
const { closeDb, getDb } = await import("../../src/db/client.js");
const { countTasksInReview, refreshReviewCapHolds, reviewCapDetail, reviewCapReached } =
  await import("../../src/services/task-review-cap.js");
const { applySettingsPatch } = await import("../../src/services/settings.js");
const { tasks, projects } = await import("../../src/db/schema.js");

const tmpDb = path.join(os.tmpdir(), `task-review-cap-test-${process.pid}.db`);

describe("task-review-cap", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    getDb().delete(tasks).run();
    getDb().delete(projects).run();
  });

  async function setup(project: Partial<typeof projects.$inferInsert> = {}) {
    const app = await buildApp();
    // With Task Master off no review ever starts, so there is no phase to read.
    applySettingsPatch(app, { taskMaster: { enabled: "on" } });
    const [row] = app.db
      .insert(projects)
      .values({ name: "p", cwd: "/tmp/p", defaultReviewAgent: "claude", ...project })
      .returning()
      .all();
    let issueNumber = 0;
    const insert = (values: Partial<typeof tasks.$inferInsert> = {}) =>
      app.db
        .insert(tasks)
        .values({
          projectId: row.id,
          issueNumber: ++issueNumber,
          title: "t",
          status: "reviewing",
          worktreePath: "/tmp/p/wt",
          prNumber: 1,
          ...values,
        })
        .returning()
        .all()[0];
    return { app, insert };
  }

  const approved = {
    reviewRunId: "r0",
    reviewRunIngestedId: "r0",
    lastReviewVerdict: "approved",
  } as const;

  it("counts reviewing tasks that the machine is still working on", async () => {
    const { app, insert } = await setup();
    insert();
    insert({ reviewRunId: "r1" });
    // Capped, but the last review is still in flight: not announced yet.
    insert({ autoReturnRounds: 50, reviewRunId: "r2" });
    insert({ status: "in_progress" });
    insert({ status: "done" });
    insert({ archivedAt: new Date() });
    expect(countTasksInReview(app)).toBe(3);
    await app.close();
  });

  it.each<[string, Partial<typeof tasks.$inferInsert>]>([
    ["a needs-a-human reason", { needsHumanReason: "blocked-threads" }],
    ["an approval only a human can give", approved],
    ["a failed review post", { reviewPostPending: "review-post-failed" }],
    [
      "a spent and announced round budget",
      { autoReturnRounds: 10, autoReturnCapAnnouncedAt: new Date() },
    ],
    ["a failed push", { prNumber: null, githubSyncError: "push refused" }],
    [
      "a rate-limited review nothing retries",
      { reviewRunId: "r1", reviewProviderLimitedRunId: "r1" },
    ],
  ])("does not count a task with %s", async (_name, values) => {
    const { app, insert } = await setup();
    insert(values);
    expect(countTasksInReview(app)).toBe(0);
    await app.close();
  });

  it("does not count a task nothing will review", async () => {
    const { app, insert } = await setup({ defaultReviewAgent: null });
    insert();
    expect(countTasksInReview(app)).toBe(0);
    await app.close();
  });

  it("counts an approval the sweep will take by itself", async () => {
    const { app, insert } = await setup({ autoApprove: true });
    insert(approved);
    expect(countTasksInReview(app)).toBe(1);
    await app.close();
  });

  it("adds running first-round workers to the reviews when checking the limit", async () => {
    const { app, insert } = await setup();
    insert();
    insert({ status: "in_progress", autoReturnRounds: 0 });
    // A fix round and an archived worker take no new review slot.
    insert({ status: "in_progress", autoReturnRounds: 1 });
    insert({ status: "in_progress", archivedAt: new Date() });
    const held = insert({
      status: "ready",
      queuedAt: new Date(),
      failureReason: reviewCapDetail(1, 1),
      dispatchHeld: true,
    });

    applySettingsPatch(app, { taskMaster: { maxInReview: 2 } });
    expect(reviewCapReached(app)).toEqual({ inReview: 2, limit: 2 });
    expect(refreshReviewCapHolds(app)).toBe(false);
    const row = app.db
      .select()
      .from(tasks)
      .all()
      .find((t) => t.id === held.id);
    expect(row?.failureReason).toBe("Waiting for reviews to finish (2 of 2)");
    await app.close();
  });

  it("updates the held text when the numbers change and drops it when the limit lifts", async () => {
    const { app, insert } = await setup();
    insert();
    insert();
    const held = insert({
      status: "ready",
      queuedAt: new Date(),
      failureReason: reviewCapDetail(1, 1),
      dispatchHeld: true,
    });
    const other = insert({
      status: "ready",
      queuedAt: new Date(),
      failureReason: "Waiting for #3 to close",
    });
    const read = (id: number) =>
      app.db
        .select()
        .from(tasks)
        .all()
        .find((t) => t.id === id)!;

    applySettingsPatch(app, { taskMaster: { maxInReview: 1 } });
    expect(refreshReviewCapHolds(app)).toBe(false);
    expect(read(held.id).failureReason).toBe("Waiting for reviews to finish (2 of 1)");

    applySettingsPatch(app, { taskMaster: { maxInReview: 0 } });
    expect(refreshReviewCapHolds(app)).toBe(true);
    expect(read(held.id)).toMatchObject({ failureReason: null, dispatchHeld: false });
    expect(read(other.id).failureReason).toBe("Waiting for #3 to close");
    await app.close();
  });

  it.each([
    [7, 7],
    [0, 0],
    [101, 0],
    [-1, 0],
    [2.5, 0],
    ["4", 0],
  ])("stores maxInReview %s sent over PATCH /api/settings as %s", async (sent, stored) => {
    const app = await buildApp();
    const res = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { maxInReview: sent } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().taskMaster.maxInReview).toBe(stored);
    await app.close();
  });
});

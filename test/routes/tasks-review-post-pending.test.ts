import { describe, it, expect } from "vitest";
import { createTaskProject, insertTaskRow } from "../helpers/tasks-routes-harness.js";
import { tasks } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { GET } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

// The `reviewPostPending` boolean that withAutoReturnCapped derives from the
// raw retry marker (#2749). Split out of tasks.test.ts, which the file-size
// ratchet won't let grow. test/setup.ts gives the file its own database.
describe("task responses carry reviewPostPending (#2749)", () => {
  it("is true on the list and detail while a marker is set, false once it clears, and never leaks the raw payload", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp", "post-pending");
    const marker = JSON.stringify({
      key: "1-1",
      body: "<!-- mullion-review-post:1-1 -->\nsecret body",
      verdict: "approved",
      posted: false,
      createdAt: Date.now(),
    });
    const task = await insertTaskRow(app, {
      projectId,
      title: "pending post",
      status: "reviewing",
      reviewPostPending: marker,
    });

    const read = async () => {
      const list = await GET(app, "/api/tasks");
      const detail = await GET(app, `/api/tasks/${task.id}`);
      expect(detail.statusCode).toBe(200);
      return {
        list: (list.json() as Array<{ id: number }>).find((t) => t.id === task.id) as Record<
          string,
          unknown
        >,
        detail: detail.json() as Record<string, unknown>,
      };
    };

    let { list, detail } = await read();
    expect(list.reviewPostPending).toBe(true);
    expect(detail.reviewPostPending).toBe(true);
    expect(JSON.stringify(detail)).not.toContain("secret body");

    app.db.update(tasks).set({ reviewPostPending: null }).where(eq(tasks.id, task.id)).run();
    ({ list, detail } = await read());
    expect(list.reviewPostPending).toBe(false);
    expect(detail.reviewPostPending).toBe(false);
  });
});

import { describe, it, expect } from "vitest";
import { sessions } from "../../src/db/schema.js";
import { createTaskProject, insertTaskRow } from "../helpers/tasks-routes-harness.js";
import { GET } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

// #2940 — a rate-limit park clears `sessionId`, so the board needs the reset
// time and the task timeline needs the old worker sessions (not the review).
// test/setup.ts gives the file its own database.
describe("tasks route: rate-limit park fields", () => {
  it("exposes rateLimitUntil and workerSessionIds on both GETs", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/demo-park", "demo-park");
    const reset = new Date(Date.now() + 60 * 60 * 1000);
    reset.setMilliseconds(0);

    const row = await insertTaskRow(app, {
      projectId,
      issueNumber: 46,
      title: "A parked task",
      status: "ready",
      rateLimitUntil: reset,
      failureReason: "rate limited; held until the provider reset",
    });
    const mk = (name: string) =>
      app.db
        .insert(sessions)
        .values({ projectId, command: "codex", status: "killed", taskId: row.id, name })
        .returning({ id: sessions.id })
        .get().id;
    mk(`Task #${row.id} · worker`);
    mk(`Task #${row.id} · review`);
    const second = mk(`Task #${row.id} · worker`);

    const expected = { rateLimitUntil: reset.toISOString(), workerSessionIds: [second] };
    const list = (await GET(app, "/api/tasks")).json() as { id: number }[];
    expect(list.find((t) => t.id === row.id)).toMatchObject(expected);
    expect((await GET(app, `/api/tasks/${row.id}`)).json()).toMatchObject(expected);
  });
});

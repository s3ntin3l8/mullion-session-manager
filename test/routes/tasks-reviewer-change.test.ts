// #4624 — PATCH /api/tasks/:id keeps the reviewer editable after the claim,
// except while a review is running or starting.
import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createTaskProject,
  createSessionId,
  insertTaskRow,
  readTaskRow,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import { PATCH, GET } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

setupTasksRouteTestLifecycle("tasks-reviewer-change");

type TaskValues = Omit<Parameters<typeof insertTaskRow>[1], "projectId" | "title">;

async function taskWith(values: TaskValues) {
  const app = await buildTestApp();
  const projectId = await createTaskProject(app, "/tmp", "reviewer-change");
  const sessionId = await createSessionId(app, { projectId, command: "bash" });
  const task = await insertTaskRow(app, {
    projectId,
    title: "claimed task",
    agent: "claude",
    agentCommand: "claude",
    reviewAgent: "codex",
    ...values,
  });
  return { app, task, sessionId };
}

const patch = (app: TestApp, id: number, payload: Record<string, unknown>) =>
  PATCH(app, `/api/tasks/${id}`, payload);

describe("PATCH /api/tasks/:id reviewer after the claim (#4624)", () => {
  it.each(["claimed", "in_progress", "reviewing"])(
    "stores the reviewer while %s",
    async (status) => {
      const { app, task } = await taskWith({ status, reviewerModel: "gpt-5" });

      const res = await patch(app, task.id, { reviewAgent: "claude" });

      expect(res.statusCode).toBe(200);
      const row = await readTaskRow(app, task.id);
      expect(row.reviewAgent).toBe("claude");
      // Another agent family: the stored model no longer applies.
      expect(row.reviewerModel).toBeNull();
      expect(row.agent).toBe("claude");
    },
  );

  it("stores a reviewer model on its own", async () => {
    const { app, task } = await taskWith({ status: "in_progress" });

    const res = await patch(app, task.id, { reviewerModel: "gpt-5" });

    expect(res.statusCode).toBe(200);
    expect((await readTaskRow(app, task.id)).reviewerModel).toBe("gpt-5");
  });

  it.each([
    ["agent", { agent: "codex" }, "agents"],
    ["model", { model: "opus" }, "models"],
    ["smallModel", { smallModel: "claude-haiku-5-5" }, "models"],
    ["hostOverride", { hostOverride: "local" }, "the host"],
  ])("refuses a request that also carries %s, storing nothing", async (_field, extra, what) => {
    const { app, task } = await taskWith({ status: "reviewing" });

    const res = await patch(app, task.id, { reviewAgent: "claude", ...extra });

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(`Cannot edit ${what} for a task in status "reviewing"`);
    expect((await readTaskRow(app, task.id)).reviewAgent).toBe("codex");
  });

  it("still refuses the reviewer of a done task", async () => {
    const { app, task } = await taskWith({ status: "done" });

    const res = await patch(app, task.id, { reviewAgent: "claude" });

    expect(res.statusCode).toBe(409);
  });

  async function inFlight(values: (sessionId: number) => TaskValues) {
    const { app, task, sessionId } = await taskWith({ status: "reviewing" });
    const { tasks } = await import("../../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    app.db.update(tasks).set(values(sessionId)).where(eq(tasks.id, task.id)).run();
    return { app, task };
  }

  it.each<[string, (sessionId: number) => TaskValues]>([
    ["a review session", (id) => ({ reviewSessionId: id })],
    ["a Hermes run", () => ({ reviewRunId: "run_1" })],
    ["a claimed start", () => ({ reviewSpawnClaimedAt: new Date() })],
  ])("refuses the change while %s is in flight", async (_name, values) => {
    const { app, task } = await inFlight(values);

    for (const payload of [{ reviewAgent: "claude" }, { reviewerModel: "gpt-5" }]) {
      const res = await patch(app, task.id, payload);
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("wait for it or stop it");
    }
    const row = await readTaskRow(app, task.id);
    expect(row.reviewAgent).toBe("codex");
    expect(row.reviewerModel).toBeNull();
    expect((await GET(app, `/api/tasks/${task.id}`)).json().reviewInFlight).toBe(true);
  });

  it.each<[string, (sessionId: number) => TaskValues]>([
    // A spawned session leaves its claim behind.
    [
      "an ingested session review",
      (id) => ({
        reviewSessionId: id,
        reviewFindingsIngestedSessionId: id,
        reviewSpawnClaimedAt: new Date(),
      }),
    ],
    ["an ingested run", () => ({ reviewRunId: "run_1", reviewRunIngestedId: "run_1" })],
    [
      "a session held for its provider's limit",
      (id) => ({ reviewSessionId: id, reviewProviderLimitedSessionId: id }),
    ],
    [
      "a run held for its provider's limit",
      () => ({ reviewRunId: "run_1", reviewProviderLimitedRunId: "run_1" }),
    ],
    ["an abandoned claim", () => ({ reviewSpawnClaimedAt: new Date(Date.now() - 60 * 60_000) })],
  ])("accepts the change with %s", async (_name, values) => {
    const { app, task } = await inFlight(values);

    const res = await patch(app, task.id, { reviewAgent: "claude" });

    expect(res.statusCode).toBe(200);
    expect(res.json().reviewInFlight).toBe(false);
    expect(res.json()).not.toHaveProperty("reviewSpawnClaimedAt");
  });
});

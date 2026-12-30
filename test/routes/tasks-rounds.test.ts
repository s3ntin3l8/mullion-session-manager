// Issue #4177 — the round of the current worker session on GET /api/tasks, and
// the start/end times and external review on GET /api/tasks/:id/usage.
import { describe, it, expect, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createTaskProject,
  insertTaskRow,
} from "../helpers/tasks-routes-harness.js";
import { GET } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { hosts, sessions, sessionUsage } from "../../src/db/schema.js";
import { deleteHost } from "../../src/services/host-registry.js";
import { reconcileExitedSessions } from "../../src/services/session-reconciler.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

type App = Awaited<ReturnType<typeof buildTestApp>>;
type Reason = (typeof sessionUsage.$inferInsert)["roundReason"];

const REASONS: Reason[] = [
  "claim",
  "review",
  "suggestions",
  "ci",
  "pr-comment",
  "conflict",
  "rebase",
  "retry",
];

function addSession(app: App, projectId: number) {
  return app.db.insert(sessions).values({ projectId, command: "claude" }).returning().get();
}

function addUsage(app: App, sessionId: number, taskId: number, roundReason: Reason) {
  app.db
    .insert(sessionUsage)
    .values({ sessionId, taskId, role: "worker", roundReason, agent: "claude", model: "m" })
    .run();
}

async function addTaskInRound(app: App, projectId: number, reason: Reason | null) {
  const session = addSession(app, projectId);
  const task = await insertTaskRow(app, {
    projectId,
    title: reason ?? "none",
    status: "in_progress",
    sessionId: session.id,
  });
  if (reason) addUsage(app, session.id, task.id, reason);
  return { task, session };
}

/** How many statements one GET /api/tasks prepares. */
async function listStatements(app: App): Promise<number> {
  const client = (app.db as unknown as { $client: { prepare: (sql: string) => unknown } }).$client;
  const spy = vi.spyOn(client, "prepare");
  await GET(app, "/api/tasks");
  const count = spy.mock.calls.filter(([sql]) => sql.includes("session_usage")).length;
  spy.mockRestore();
  return count;
}

describe("tasks route: rounds (#4177)", () => {
  it("names the current worker session's round on every row, in the list's own query", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/demo-rounds", "demo-rounds");
    const expected = new Map<number, Reason | null>();
    for (const reason of [...REASONS, null]) {
      const { task } = await addTaskInRound(app, projectId, reason);
      expected.set(task.id, reason);
    }
    const idle = await insertTaskRow(app, { projectId, title: "no worker", status: "ready" });
    expected.set(idle.id, null);

    const rows = (await GET(app, "/api/tasks")).json() as Array<{
      id: number;
      workerRoundReason: Reason | null;
      workerRoundModel: string | null;
    }>;
    expect(rows).toHaveLength(expected.size);
    for (const row of rows) {
      expect(row.workerRoundReason).toBe(expected.get(row.id));
      expect(row.workerRoundModel).toBe(expected.get(row.id) ? "m" : null);
    }

    const before = await listStatements(app);
    expect(before).toBe(1);
    for (const reason of REASONS) await addTaskInRound(app, projectId, reason);
    expect(await listStatements(app)).toBe(before);
    await app.close();
  });

  it("keeps the model of the last worker once a park clears the session", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/demo-parked", "demo-parked");
    const task = await insertTaskRow(app, { projectId, title: "parked", status: "reviewing" });
    const session = app.db
      .insert(sessions)
      .values({ projectId, command: "claude", taskId: task.id, name: "Task parked · worker" })
      .returning()
      .get();
    addUsage(app, session.id, task.id, "claim");

    const [row] = (await GET(app, "/api/tasks")).json() as Array<{ workerRoundModel: string }>;
    expect(row!.workerRoundModel).toBe("m");
    await app.close();
  });

  it("returns each session's start and end, and the stored Hermes run", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/demo-rounds-usage", "demo-rounds-usage");
    const { task, session } = await addTaskInRound(app, projectId, "claim");
    const usage = async () => (await GET(app, `/api/tasks/${task.id}/usage`)).json();
    const setStatus = (status: "active" | "killed") =>
      app.db.update(sessions).set({ status }).where(eq(sessions.id, session.id)).run();

    let body = await usage();
    expect(body.sessions[0].startedAt).toBe(session.createdAt.toISOString().slice(0, 19) + ".000Z");
    expect(body.sessions[0].endedAt).toBeNull();
    expect(body.externalReviews).toEqual([]);

    setStatus("killed");
    body = await usage();
    expect(Date.parse(body.sessions[0].endedAt)).toBeGreaterThanOrEqual(
      Date.parse(body.sessions[0].startedAt),
    );
    setStatus("active");
    expect((await usage()).sessions[0].endedAt).toBeNull();

    // The reconciler finds a session gone after the fact (a host reboot, say),
    // so its flip says nothing about when the session ended.
    app.db
      .update(sessions)
      .set({ createdAt: new Date(Date.now() - 60_000) })
      .where(eq(sessions.id, session.id))
      .run();
    vi.spyOn(app.pty, "isMasterAliveStateBatch").mockImplementation(async (ids) =>
      Object.fromEntries(ids.map((id) => [id, "dead" as const])),
    );
    await reconcileExitedSessions(app);
    expect(app.db.select().from(sessions).where(eq(sessions.id, session.id)).get()?.status).toBe(
      "exited",
    );
    expect((await usage()).sessions[0].endedAt).toBeNull();

    // Removing a host marks its sessions killed without having seen them end.
    app.db.insert(hosts).values({ id: "gone", name: "gone" }).run();
    app.db
      .update(sessions)
      .set({ status: "active", hostId: "gone" })
      .where(eq(sessions.id, session.id))
      .run();
    deleteHost(app, "gone");
    expect((await usage()).sessions[0].endedAt).toBeNull();

    const dispatched = new Date("2026-10-01T08:00:00.000Z");
    const verdict = new Date("2026-10-01T08:10:00.000Z");
    const run = { reviewRunId: "run-1", reviewRunDispatchedAt: dispatched };
    const reviewed = await insertTaskRow(app, {
      projectId,
      title: "hermes",
      status: "reviewing",
      ...run,
    });
    const reviews = async (id: number) =>
      (await GET(app, `/api/tasks/${id}/usage`)).json().externalReviews;
    expect(await reviews(reviewed.id)).toEqual([
      { startedAt: dispatched.toISOString(), endedAt: null, running: true },
    ]);

    const landed = await insertTaskRow(app, {
      projectId,
      title: "hermes landed",
      status: "done",
      ...run,
      reviewRunIngestedId: "run-1",
      lastReviewVerdictAt: verdict,
    });
    expect(await reviews(landed.id)).toEqual([
      { startedAt: dispatched.toISOString(), endedAt: verdict.toISOString(), running: false },
    ]);

    const unsent = await insertTaskRow(app, {
      projectId,
      title: "unsent",
      status: "reviewing",
      reviewRunId: "unsent:1",
      reviewRunDispatchedAt: dispatched,
    });
    expect(await reviews(unsent.id)).toEqual([]);
    await app.close();
  });
});

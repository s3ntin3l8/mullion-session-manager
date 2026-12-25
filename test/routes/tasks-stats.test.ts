// Issue #4484 — GET /api/tasks/stats over seeded rows.
import { describe, expect, it, vi } from "vitest";
// Must come before any import below that could load node-pty or child_process.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import { createTaskProject, type TestApp } from "../helpers/tasks-routes-harness.js";
import { buildTestApp } from "../helpers/app.js";
import type { TaskStats } from "../../src/shared/api-types/task-stats.js";

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>()),
);

const { sessions, sessionUsage, tasks } = await import("../../src/db/schema.js");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 12:00 UTC `n` days ago, so an hour either way stays on the same UTC day. */
const noon = (n: number) => {
  const today = new Date().toISOString().slice(0, 10);
  return Date.parse(`${today}T12:00:00Z`) - n * DAY;
};

async function project(app: TestApp, name: string) {
  return createTaskProject(app, `/tmp/tasks-stats-${name}`, name);
}

interface SessionSpec {
  at: number;
  usage?: Partial<typeof sessionUsage.$inferInsert> | null;
}

function seedTask(
  app: TestApp,
  projectId: number,
  values: Partial<typeof tasks.$inferInsert> & { mergedAt: Date },
  specs: SessionSpec[] = [],
) {
  const task = app.db
    .insert(tasks)
    .values({ projectId, title: "t", status: "done", ...values })
    .returning()
    .get();
  for (const spec of specs) {
    const session = app.db
      .insert(sessions)
      .values({
        projectId,
        command: "claude",
        status: "killed",
        taskId: task.id,
        createdAt: new Date(spec.at),
      })
      .returning()
      .get();
    if (spec.usage === null) continue;
    app.db
      .insert(sessionUsage)
      .values({
        sessionId: session.id,
        taskId: task.id,
        role: "worker",
        roundReason: "claim",
        agent: "claude",
        inputTokens: 100,
        cacheCreationInputTokens: 50,
        cacheReadInputTokens: 1000,
        outputTokens: 10,
        updatedAt: new Date(spec.at),
        ...spec.usage,
      })
      .run();
  }
  return task;
}

async function stats(app: TestApp, query: string): Promise<TaskStats> {
  const res = await app.inject({ method: "GET", url: `/api/tasks/stats?${query}` });
  expect(res.statusCode).toBe(200);
  return res.json() as TaskStats;
}

describe("GET /api/tasks/stats", () => {
  it("measures a task that was sent back twice from its first session", async () => {
    const app = await buildTestApp();
    const id = await project(app, "sent-back");
    const merged = noon(1);
    seedTask(
      app,
      id,
      {
        queuedAt: new Date(merged - 5 * HOUR),
        reviewingAt: new Date(merged - HOUR),
        mergedAt: new Date(merged),
        claimedAt: new Date(merged - 2 * HOUR),
        autoReturnRounds: 2,
      },
      [
        { at: merged - 4 * HOUR },
        { at: merged - 3 * HOUR, usage: { role: "reviewer", roundReason: "review" } },
        { at: merged - 2 * HOUR, usage: { roundReason: "review" } },
        { at: merged - 90 * 60_000, usage: { roundReason: "suggestions", agent: "codex" } },
      ],
    );

    const { current } = await stats(app, `days=7&projectId=${id}`);
    expect(current.waiting).toEqual({ count: 1, median: HOUR, p90: HOUR });
    expect(current.working.median).toBe(4 * HOUR);
    expect(current.reviewToMerge.median).toBe(HOUR);
    expect(current.noFixRound).toEqual({ count: 1, share: 0 });
    expect(current.suggestionsRound).toEqual({ count: 1, share: 1 });
    expect(current.tokens).toMatchObject({
      count: 1,
      medianNewInput: 600,
      medianCacheRead: 4000,
      medianOutput: 40,
      medianNewInputAndOutput: 640,
    });
    expect(current.tokens.byRound.map((g) => [g.role, g.roundReason, g.share])).toEqual([
      ["worker", "claim", 0.25],
      ["reviewer", "review", 0.25],
      ["worker", "review", 0.25],
      ["worker", "suggestions", 0.25],
    ]);
    expect(current.tokens.byAgent).toMatchObject([
      { agent: "claude", newInput: 450, share: 0.75, taskCount: 1 },
      { agent: "codex", newInput: 150, share: 0.25, taskCount: 1 },
    ]);
  });

  it("leaves out what it cannot measure instead of counting zero", async () => {
    const app = await buildTestApp();
    const id = await project(app, "unknowns");
    const merged = noon(1);
    const at = new Date(merged);
    // Retried: queued again after its first session.
    seedTask(app, id, { queuedAt: new Date(merged - HOUR), mergedAt: at }, [
      { at: merged - 2 * HOUR },
    ]);
    // No session at all.
    seedTask(app, id, { queuedAt: new Date(merged - HOUR), mergedAt: at });
    // One session never read, one without a usage record, and an archived task.
    seedTask(app, id, { mergedAt: at }, [
      { at: merged - HOUR },
      { at: merged - HOUR, usage: { updatedAt: null, agent: "opencode" } },
    ]);
    seedTask(app, id, { mergedAt: at, archivedAt: at }, [
      { at: merged - HOUR },
      { at: merged - HOUR, usage: null },
    ]);

    const { current } = await stats(app, `days=7&projectId=${id}`);
    expect(current.merged).toBe(4);
    expect(current.waiting).toEqual({ count: 0, median: null, p90: null });
    expect(current.working.count).toBe(3);
    expect(current.reviewToMerge.count).toBe(0);
    expect(current.suggestionsRound.count).toBe(3);
    // Only the retried task has every session read.
    expect(current.tokens.count).toBe(1);
  });

  it("puts a task on the day of the given time zone and splits off the period before", async () => {
    const app = await buildTestApp();
    const id = await project(app, "days");
    // 20:00 UTC is already the next day in Tokyo.
    const late = noon(2) + 8 * HOUR;
    seedTask(app, id, { mergedAt: new Date(late) });
    seedTask(app, id, { mergedAt: new Date(noon(9)) });
    seedTask(app, id, { mergedAt: new Date(noon(40)) });

    const utc = await stats(app, `days=7&projectId=${id}`);
    const tokyo = await stats(app, `days=7&projectId=${id}&timeZone=Asia/Tokyo`);
    expect(utc.timeZone).toBe("UTC");
    expect(utc.current.days).toHaveLength(7);
    expect(utc.current.days.filter((d) => d.merged > 0)).toEqual([
      { date: new Date(late).toISOString().slice(0, 10), merged: 1 },
    ]);
    expect(tokyo.current.days.find((d) => d.merged === 1)?.date).toBe(
      new Date(late + 9 * HOUR).toISOString().slice(0, 10),
    );
    expect(utc.previous.merged).toBe(1);
    // The month view reaches the 9-day-old task, and its period before the 40-day one.
    const month = await stats(app, `days=30&projectId=${id}`);
    expect(month.current.merged).toBe(2);
    expect(month.previous.merged).toBe(1);
  });

  it("answers an empty period and filters by project", async () => {
    const app = await buildTestApp();
    const empty = await project(app, "empty");
    const other = await project(app, "other");
    seedTask(app, other, { mergedAt: new Date(noon(1)) });

    const res = await stats(app, `days=7&projectId=${empty}`);
    expect(res.current.merged).toBe(0);
    expect(res.current.noFixRound).toEqual({ count: 0, share: null });
    expect(res.current.tokens).toMatchObject({ count: 0, medianNewInput: null, byRound: [] });
    expect(res.current.days.every((d) => d.merged === 0)).toBe(true);
    expect((await stats(app, `days=7&projectId=${other}`)).current.merged).toBe(1);
    expect((await stats(app, "days=7")).current.merged).toBeGreaterThanOrEqual(1);
  });

  it.each([
    "",
    "days=14",
    "days=7&projectId=x",
    "days=7&projectId=0",
    "days=7&timeZone=Mars/Olympus",
    "days=7&timeZone=%2B01:00",
  ])("rejects %s", async (query) => {
    const app = await buildTestApp();
    const res = await app.inject({ method: "GET", url: `/api/tasks/stats?${query}` });
    expect(res.statusCode).toBe(400);
  });
});

// Issue #4484 — the demo's rows for the stats page: both periods have data, the
// tasks stay off the board, and some usage is unread.
import { describe, expect, it, vi } from "vitest";
// Must come before any import below that could load node-pty or child_process.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import { createTaskProject } from "../helpers/tasks-routes-harness.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>()),
);

const { insertDemoStats } = await import("../../src/services/demo-stats-fixtures.js");
const { getTaskStats } = await import("../../src/services/task-stats-query.js");
const { tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

describe("insertDemoStats", () => {
  it("seeds two periods of archived, merged tasks with partial usage", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/demo-stats", "demo-stats");
    const now = Date.parse("2026-12-20T12:00:00Z");

    const inserted = insertDemoStats(app, projectId, now);

    const rows = app.db.select().from(tasks).where(eq(tasks.projectId, projectId)).all();
    expect(rows).toHaveLength(inserted);
    expect(rows.every((t) => t.mergedAt !== null && t.archivedAt !== null)).toBe(true);
    const stats = getTaskStats(app, { days: 7, timeZone: "UTC", projectId, now: new Date(now) });
    expect(stats.current.merged + stats.previous.merged).toBe(inserted);
    expect(stats.previous.merged).toBeGreaterThan(0);
    expect(stats.current.tokens.count).toBeGreaterThan(0);
    expect(stats.current.tokens.count).toBeLessThan(stats.current.merged);
  });
});

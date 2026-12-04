// The task API payload's worker-nudge fields (#3179): this spell's count, the
// cap and the last nudge time, applied by the serializer so the card never
// re-derives the spell rule.
import { describe, it, expect } from "vitest";
import os from "node:os";
import { projects } from "../../src/db/schema.js";
import { MAX_WORKER_NUDGES } from "../../src/services/task-nudge.js";
import { insertTaskRow } from "../helpers/tasks-routes-harness.js";
import { GET } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

// test/setup.ts gives the file its own database.
const CLAIMED = new Date("2026-11-16T11:00:00Z");
const NUDGED = new Date("2026-11-16T11:30:00Z");

describe("GET /api/tasks nudge fields (#3179)", () => {
  it("carries this spell's count, the cap and the last nudge time; a stale spell reads 0", async () => {
    const app = await buildTestApp();
    const [project] = app.db
      .insert(projects)
      .values({ name: "nudge-route", cwd: os.tmpdir() })
      .returning()
      .all();
    const add = (issueNumber: number, lastNudgedAt: Date) =>
      insertTaskRow(app, {
        projectId: project.id,
        issueNumber,
        title: `t${issueNumber}`,
        status: "in_progress",
        claimedAt: CLAIMED,
        nudgeCount: 2,
        lastNudgedAt,
      });
    const fresh = await add(1, NUDGED);
    const stale = await add(2, new Date(CLAIMED.getTime() - 60_000));

    const list = (await GET(app, "/api/tasks")).json() as {
      id: number;
      nudgeCount: number;
      nudgeLimit: number;
      lastNudgedAt: string | null;
    }[];
    expect(list.find((t) => t.id === fresh.id)).toMatchObject({
      nudgeCount: 2,
      nudgeLimit: MAX_WORKER_NUDGES,
      lastNudgedAt: NUDGED.toISOString(),
    });
    expect(list.find((t) => t.id === stale.id)!.nudgeCount).toBe(0);

    const one = (await GET(app, `/api/tasks/${fresh.id}`)).json();
    expect(one).toMatchObject({ nudgeCount: 2, nudgeLimit: MAX_WORKER_NUDGES });
  });
});

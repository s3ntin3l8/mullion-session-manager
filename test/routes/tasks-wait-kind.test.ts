// #4224 — `waitKind` on GET /api/tasks, one case per kind, with the hold texts
// the dispatcher really writes.
import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createTaskProject,
  insertTaskRow,
} from "../helpers/tasks-routes-harness.js";
import { GET } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { PROJECT_SLOT_WAIT_DETAIL, RATE_LIMIT_PARK_REASON } from "../../src/shared/constants.js";
import { quotaHoldDetail } from "../../src/services/task-runway-hold.js";
import { reviewCapDetail } from "../../src/services/task-review-cap.js";
import { workerSlotWaitDetail } from "../../src/services/task-worker-slots.js";
import { CODEX_TRUST_HOLD_DETAIL } from "../../src/services/task-codex-trust-hold.js";
import { describePreparing } from "../../src/services/checkout-materialize.js";
import { isBlockedHoldDetail } from "../../src/services/task-blocked-hold.js";
import { FEATURE_HOLD_PREFIX } from "../../src/services/task-feature-hold.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

const BLOCKERS = JSON.stringify([
  { owner: "acme", repo: "widgets", number: 12, title: "x", htmlUrl: null },
]);
const open = { issueNumber: 7, dependencyCount: 1, blockedBy: BLOCKERS };
const unchecked = { issueNumber: 7, dependencyCount: null };
const inAnHour = new Date(Date.now() + 60 * 60 * 1000);
const quota = quotaHoldDetail({
  target: "anthropic",
  reason: "weekly limit",
  since: new Date(),
  resetAt: inAnHour,
});
const queued = (failureReason: string | null) => ({
  status: "ready" as const,
  queuedAt: new Date(),
  failureReason,
});

const CASES = [
  ["blocker", "with a blocker", { status: "ready", ...open }],
  ["blocker-check", "unchecked", { status: "ready", ...unchecked }],
  ["slot", "no reason (global cap)", queued(null)],
  ["slot", "a full host", queued(workerSlotWaitDetail(["build-1"]))],
  ["slot", "the review limit", queued(reviewCapDetail(2, 2))],
  ["slot", "a full project", queued(PROJECT_SLOT_WAIT_DETAIL)],
  ["slot", "a blocker hold whose blocker closed", queued("Waiting for #12 to close")],
  ["limit", "a quota hold", queued(quota)],
  ["limit", "a rate-limit park", { status: "ready", rateLimitUntil: inAnHour }],
  ["slot", "the park reason", queued(RATE_LIMIT_PARK_REASON)],
  ["other", "Codex trust", queued(CODEX_TRUST_HOLD_DETAIL)],
  ["other", "a part held for its feature build", queued(`${FEATURE_HOLD_PREFIX}7`)],
  ["other", "a planned epic", queued("Planned feature build: use Build as one feature")],
  ["other", "a checkout being prepared", queued(describePreparing("build-1"))],
  ["other", "a failed attempt", queued("worktree creation failed")],
  [null, "a ready task that can start", { status: "ready" }],
  [
    "slot",
    "a past rate-limit reset",
    {
      status: "ready",
      rateLimitUntil: new Date(Date.now() - 1000),
      failureReason: RATE_LIMIT_PARK_REASON,
    },
  ],
  [null, "a running task", { status: "in_progress", ...open }],
  [null, "a failed task", { status: "failed", failureReason: "boom" }],
] as const;

describe("tasks route: waitKind", () => {
  it("counts a planned epic's hold as a blocked hold, so it is no file writer", () => {
    expect(isBlockedHoldDetail("Planned feature build: use Build as one feature")).toBe(true);
  });

  it("names why each task waits, on the list and the detail", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/demo-wait-kind", "demo-wait-kind");
    const ids: number[] = [];
    for (const [, name, values] of CASES) {
      // One issue per task: (project, issue number) is unique.
      const issue = "issueNumber" in values ? { issueNumber: 100 + ids.length } : {};
      const row = await insertTaskRow(app, { projectId, title: name, ...values, ...issue });
      ids.push(row.id);
    }

    const list = (await GET(app, "/api/tasks")).json() as Array<{
      id: number;
      waitKind: string | null;
    }>;
    const byId = new Map(list.map((t) => [t.id, t.waitKind]));
    expect(CASES.map(([, name], i) => [name, byId.get(ids[i])])).toEqual(
      CASES.map(([kind, name]) => [name, kind]),
    );

    const one = await GET(app, `/api/tasks/${ids[0]}`);
    expect(one.json()).toMatchObject({ waitKind: "blocker" });
    await app.close();
  });

  it("reports no blockers for a finished task, whatever is still stored", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/demo-wait-done", "demo-wait-done");
    for (const [issueNumber, status] of [
      [1, "done"],
      [2, "cancelled"],
      [3, "ready"],
    ] as const) {
      const values = { ...open, issueNumber, status };
      await insertTaskRow(app, { projectId, title: status, ...values });
    }

    const list = (await GET(app, `/api/tasks?projectId=${projectId}`)).json() as Array<{
      title: string;
      blockedState: string;
      blockers: unknown[];
    }>;
    const seen = list.map((t) => [t.title, t.blockedState, t.blockers.length]);
    expect(seen.sort()).toEqual([
      ["cancelled", "clear", 0],
      ["done", "clear", 0],
      ["ready", "blocked", 1],
    ]);
    await app.close();
  });

  it("reads an automatically queued task as waiting for a slot when all are taken", async () => {
    const app = await buildTestApp();
    const config = app.config as {
      MULLION_TASK_MASTER_ENABLED: boolean;
      MULLION_TASK_MAX_CONCURRENT: number;
    };
    config.MULLION_TASK_MASTER_ENABLED = true;
    config.MULLION_TASK_MAX_CONCURRENT = 0;
    const projectId = await createTaskProject(app, "/tmp/demo-wait-full", "demo-wait-full");
    const { id } = await insertTaskRow(app, { projectId, title: "t", status: "ready" });

    expect((await GET(app, `/api/tasks/${id}`)).json()).toMatchObject({ waitKind: "slot" });
    await app.close();
  });
});

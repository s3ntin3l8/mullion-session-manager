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
const claimed = (failureReason: string | null) => ({ status: "claimed" as const, failureReason });

const CASES = [
  ["blocker", "ready with a blocker", { status: "ready", ...open }],
  ["blocker", "claimed with a blocker", { ...claimed("Waiting for #12 to close"), ...open }],
  ["blocker-check", "ready, unchecked", { status: "ready", ...unchecked }],
  ["blocker-check", "claimed, unchecked", { ...claimed(null), ...unchecked }],
  ["slot", "no reason (global cap)", claimed(null)],
  ["slot", "a full host", claimed(workerSlotWaitDetail(["build-1"]))],
  ["slot", "the review limit", claimed(reviewCapDetail(2, 2))],
  ["slot", "a full project", claimed(PROJECT_SLOT_WAIT_DETAIL)],
  ["slot", "a blocker hold whose blocker closed", claimed("Waiting for #12 to close")],
  ["limit", "a quota hold", claimed(quota)],
  ["limit", "a rate-limit park", { status: "ready", rateLimitUntil: inAnHour }],
  ["limit", "the park reason", claimed(RATE_LIMIT_PARK_REASON)],
  ["other", "Codex trust", claimed(CODEX_TRUST_HOLD_DETAIL)],
  ["other", "a part held for its feature build", claimed(`${FEATURE_HOLD_PREFIX}7`)],
  ["other", "a planned epic", claimed("Planned feature build: use Build as one feature")],
  ["other", "a checkout being prepared", claimed(describePreparing("build-1"))],
  ["other", "a failed attempt", claimed("worktree creation failed")],
  [null, "a ready task that can start", { status: "ready" }],
  [
    null,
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
});

// #2750 — a human Reject resets the auto-rebase budget, so a worker that
// failed to rebase can be followed by a fresh auto-rebase. Its own file: the
// routes' test file is at its file-size ceiling.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  createTaskProject,
  insertTaskRow,
  readTaskRow,
} from "../helpers/tasks-routes-harness.js";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());

// Never let a real systemd-run fire (test/global-setup.ts, issue #2003).
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { retryPendingReviewPosts } = await import("../../src/services/task-review-post.js");

// test/setup.ts gives the file its own database.
beforeAll(() => {
  process.env.MULLION_TASK_MASTER_ENABLED = "true";
});

afterAll(() => {
  delete process.env.MULLION_TASK_MASTER_ENABLED;
});

describe("POST /api/tasks/:id/reject — rebase budget", () => {
  it("resets rebaseAttempts and clears a merge-tied needs-a-human reason", async () => {
    const app = await buildTestApp();
    const row = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp", "reject-rebase-p"),
      title: "rebase budget spent",
      status: "reviewing",
      rebaseAttempts: 2,
      mergeError: "Conflicts with main — auto-rebase gave up after 2 attempt(s)",
      needsHumanReason: "rebase-exhausted",
    });

    const res = await POST(app, `/api/tasks/${row.id}/reject`, {});

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "in_progress",
      rebaseAttempts: 0,
      needsHumanReason: null,
    });
  });

  it("leaves a failed review-post marker for the sweep, which drops it once the task is in_progress", async () => {
    const app = await buildTestApp();
    const row = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp", "reject-marker-p"),
      title: "post failed",
      status: "reviewing",
      reviewPostPending: "review-post-failed",
      needsHumanReason: "review-post-failed",
    });

    const res = await POST(app, `/api/tasks/${row.id}/reject`, {});

    expect(res.statusCode).toBe(200);
    const read = () => readTaskRow(app, row.id);
    // The route owns the status and the reason; the marker is the sweep's to drop.
    expect((await read()).status).toBe("in_progress");
    expect((await read()).needsHumanReason).toBeNull();
    expect((await read()).reviewPostPending).toBe("review-post-failed");
    await retryPendingReviewPosts(app, () => {});
    expect((await read()).reviewPostPending).toBeNull();
  });
});

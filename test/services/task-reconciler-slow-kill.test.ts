// #4335 — a remote host that takes long to answer a `terminate` must not hold
// the reconcile pass for tasks on other hosts.
import { describe, expect, it, vi } from "vitest";
import {
  mockPushDeliveryFactory,
  mockHermesIntegrationFactory,
  mockHermesTaskReviewFactory,
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  mockTaskReseedFactory,
  mockHostGitFactory,
  mockGitWorktreeFactory,
  mockGithubIntegrationFactory,
  mockGithubWriteFactory,
  mockGithubFactory,
  setupReconcilerTestLifecycle,
  inertBackendMembers,
  fakeInfo,
  openApp,
} from "../helpers/task-reconciler-harness.js";
import { seedHostResponse } from "../helpers/hosts.js";

vi.mock("../../src/services/push-delivery.js", (io) => mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

describe("reconcileTasks — a slow terminate on one host (#4335)", () => {
  setupReconcilerTestLifecycle("task-reconciler-slow-kill");

  it("processes a second host's task while the first host's kill is held open", async () => {
    const app = await openApp();
    const projectId = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "slow-kill", cwd: "/tmp" },
      })
    ).json().id as number;
    const overBudget = new Date(Date.now() - 180 * 60_000);
    const hostCwds: Record<string, string> = {};

    /** An in_progress worker on its own remote host. */
    async function remoteWorker(name: string, claimedAt: Date) {
      const host = await seedHostResponse(app, {
        name,
        baseUrl: `http://${name}.invalid:1`,
        token: "t",
      });
      const hostId = host.json().id as string;
      hostCwds[hostId] = "/remote/proj";
      const [session] = app.db
        .insert(sessions)
        .values({ projectId, command: "claude", hostId, status: "active" })
        .returning()
        .all();
      const [task] = app.db
        .insert(tasks)
        .values({
          projectId,
          title: name,
          status: "in_progress",
          sessionId: session.id,
          claimedAt,
          startedAt: claimedAt,
          budgetUsedMs: Date.now() - claimedAt.getTime(),
          worktreePath: `/remote/${name}`,
        })
        .returning()
        .all();
      return {
        hostId,
        task: () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!,
        session: () => app.db.select().from(sessions).where(eq(sessions.id, session.id)).get()!,
        terminate: vi.fn(async () => {}),
        removeWorktreeIfClean: vi.fn(async () => ({ removed: true })),
      };
    }

    const slow = await remoteWorker("slow", overBudget);
    const fast = await remoteWorker("fast", new Date());
    let answer = () => {};
    slow.terminate.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          answer = resolve;
        }),
    );
    app.db
      .update(projects)
      .set({ hostCwds: JSON.stringify(hostCwds) })
      .where(eq(projects.id, projectId))
      .run();

    // The real RemoteBackend, so `terminate` goes through its own wiring.
    const realResolveBackend = sessionBackendModule.resolveBackend;
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((appArg, id) => {
      const backend = realResolveBackend(appArg, id);
      const worker = [slow, fast].find((w) => w.hostId === id);
      if (!worker) return backend;
      Object.defineProperty(backend, "client", {
        value: { sessions: { terminate: worker.terminate } },
      });
      return Object.assign(backend, inertBackendMembers(), {
        liveStatus: async (ids: string[]) =>
          Object.fromEntries(
            ids.map((i) => [i, fakeInfo({ activity: "working", lastActivityAt: Date.now() })]),
          ),
        getRenderedScrollback: async () => "tail",
        removeWorktreeIfClean: worker.removeWorktreeIfClean,
      });
    });

    // Resolves although the slow host has not answered.
    await reconcileTasks(app);
    expect(slow.terminate).toHaveBeenCalledTimes(1);
    // The slow task itself has not gone past its kill.
    expect(slow.removeWorktreeIfClean).not.toHaveBeenCalled();

    app.db
      .update(tasks)
      .set({ claimedAt: overBudget, budgetUsedMs: Date.now() - overBudget.getTime() })
      .where(eq(tasks.id, fast.task().id))
      .run();
    await reconcileTasks(app);
    expect(fast.task().status).toBe("failed");
    expect(fast.removeWorktreeIfClean).toHaveBeenCalledTimes(1);
    expect(slow.terminate).toHaveBeenCalledTimes(1);

    // The slow task carries on once its own kill is answered.
    answer();
    await vi.waitFor(() => expect(slow.removeWorktreeIfClean).toHaveBeenCalledTimes(1));
  });
});

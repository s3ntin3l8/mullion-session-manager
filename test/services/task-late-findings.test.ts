// ingestLateFindings's own guards, retry pacing and read caches
// (task-late-findings.ts), driven directly rather than through a reconcile
// tick. Moved out of task-reconciler-late-findings.test.ts (#3734), which keeps
// the cases that go through reconcileTasks.
import { describe, it, expect, vi, afterEach } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";
import { closeOpenApps, fakeInfo, openApp } from "../helpers/task-reconciler-harness.js";

vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));

const { ingestLateFindings } = await import("../../src/services/task-late-findings.js");
const { pruneLateFindingsCaches, lateIngestFailures, MAX_LATE_INGEST_ATTEMPTS } =
  await import("../../src/services/task-late-findings-cache.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

// Fixed: the read-dedupe key includes the turn end.
const TURN_ENDED_AT = Date.now();
const finishedInfo = fakeInfo({ lastTurnEndedAt: TURN_ENDED_AT });
const APPROVED = JSON.stringify({ verdict: "approved", summary: "Late OK." });

// Load the app up front: openApp() imports it lazily, and the first test
// would otherwise pay that import inside its own timeout.
await import("../../src/app.js");

describe("late review findings after an inconclusive ingest", () => {
  afterEach(closeOpenApps);

  // A reviewing task whose latched verdict is inconclusive, with its worker
  // and review sessions.
  async function setup(opts: { sessionStatus?: "exited" } = {}) {
    const app = await openApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p-late", cwd: "/tmp" },
    });
    const mk = async () =>
      (
        await app.inject({
          method: "POST",
          url: "/api/sessions",
          payload: { projectId: project.json().id, command: "bash" },
        })
      ).json().id as number;
    const workerId = await mk();
    const reviewId = await mk();
    if (opts.sessionStatus) {
      app.db
        .update(sessions)
        .set({ status: opts.sessionStatus })
        .where(eq(sessions.id, reviewId))
        .run();
    }
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.json().id,
        title: "inconclusive review, reviewer later answers",
        status: "reviewing",
        sessionId: workerId,
        reviewSessionId: reviewId,
        reviewFindingsIngestedSessionId: reviewId,
        lastReviewVerdict: "inconclusive",
        lastReviewVerdictAt: new Date(Date.now() - 5 * 60_000),
        reviewFindings: "## Round 1\n\nReview agent ended without writing a findings file",
        worktreePath: "/tmp",
        agentCommand: "claude",
        prNumber: 9,
        claimedAt: new Date(),
      })
      .returning()
      .all();
    return { app, task };
  }

  // Unreachable through `reconcileTasks` (it passes the task's own review
  // session), so the guard is pinned on `ingestLateFindings` directly.
  it("ignores a session that is not the task's current review session", async () => {
    const { app, task } = await setup();
    const other = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId!)).get()!;
    expect(other.id).not.toBe(task.reviewSessionId);
    const readTaskReviewFindings = vi.fn().mockResolvedValue(APPROVED);
    const ingest = vi.fn();
    await ingestLateFindings(app, {
      task,
      session: other,
      info: finishedInfo as never,
      backend: { readTaskReviewFindings } as never,
      ingest,
    });
    expect(readTaskReviewFindings).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
  });

  it("retries the same file on the next tick when ingest threw", async () => {
    const { app, task } = await setup();
    const session = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, task.reviewSessionId!))
      .get()!;
    const readTaskReviewFindings = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ verdict: "approved", summary: "ok" }));
    const ingest = vi
      .fn()
      .mockRejectedValueOnce(new Error("post failed"))
      .mockResolvedValue(undefined);
    const info = finishedInfo as never;
    const run = () =>
      ingestLateFindings(app, {
        task,
        session,
        info,
        backend: { readTaskReviewFindings } as never,
        ingest,
      });
    await run(); // the throw is contained
    await run();
    expect(ingest).toHaveBeenCalledTimes(2);
    await run(); // recorded after the success: no third read
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it("retries a deferred ingest on every tick, without counting it as a failure", async () => {
    const { app, task } = await setup();
    const session = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, task.reviewSessionId!))
      .get()!;
    const readTaskReviewFindings = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ verdict: "approved", summary: "ok" }));
    const ingest = vi.fn().mockResolvedValue("deferred");
    const error = vi.spyOn(app.log, "error");
    for (let tick = 0; tick <= MAX_LATE_INGEST_ATTEMPTS; tick++) {
      await ingestLateFindings(app, {
        task,
        session,
        info: finishedInfo as never,
        backend: { readTaskReviewFindings } as never,
        ingest,
      });
    }
    expect(ingest).toHaveBeenCalledTimes(MAX_LATE_INGEST_ATTEMPTS + 1);
    expect(lateIngestFailures.has(task.id)).toBe(false);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  describe("a persistently failing ingest is retried on an interval, never dropped", () => {
    async function harness(opts: Parameters<typeof setup>[0] = {}) {
      const { app, task } = await setup(opts);
      const session = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, task.reviewSessionId!))
        .get()!;
      const readTaskReviewFindings = vi.fn().mockResolvedValue(APPROVED);
      const ingest = vi.fn().mockRejectedValue(new Error("outage"));
      const run = (t = task, info: unknown = finishedInfo) =>
        ingestLateFindings(app, {
          task: t,
          session,
          info: info as never,
          backend: { readTaskReviewFindings } as never,
          ingest,
        });
      return { app, task, run, ingest, readTaskReviewFindings };
    }
    const at = (t: number) => vi.spyOn(Date, "now").mockReturnValue(t);
    afterEach(() => vi.restoreAllMocks());

    it("waits the interval after the attempt cap, then retries and ingests exactly once", async () => {
      const { run, ingest } = await harness({ sessionStatus: "exited" });
      const t0 = Date.now();
      at(t0);
      for (let i = 0; i < 3; i++) await run(); // the per-tick attempts
      expect(ingest).toHaveBeenCalledTimes(3);
      at(t0 + 30_000);
      await run();
      expect(ingest).toHaveBeenCalledTimes(3); // still inside the 1 min wait
      at(t0 + 61_000);
      await run(); // 4th failure: wait doubles to 2 min
      expect(ingest).toHaveBeenCalledTimes(4);
      at(t0 + 61_000 + 90_000);
      await run();
      expect(ingest).toHaveBeenCalledTimes(4);
      ingest.mockResolvedValue(undefined); // outage over
      at(t0 + 61_000 + 121_000);
      await run();
      expect(ingest).toHaveBeenCalledTimes(5);
      at(t0 + 3_600_000);
      await run(); // recorded after the success: never ingested again
      expect(ingest).toHaveBeenCalledTimes(5);
    });

    it("caps the wait at 15 minutes", async () => {
      const { run, ingest } = await harness({ sessionStatus: "exited" });
      let now = Date.now();
      for (let i = 0; i < 12; i++) {
        at(now);
        await run();
        now += 15 * 60_000 + 1; // always past any ceiling-bounded wait
      }
      expect(ingest).toHaveBeenCalledTimes(12);
      // The last attempt ran one step back; the wait after it is the ceiling.
      const lastAttemptAt = now - (15 * 60_000 + 1);
      at(lastAttemptAt + 14 * 60_000);
      await run();
      expect(ingest).toHaveBeenCalledTimes(12); // a lower ceiling would retry here
      at(lastAttemptAt + 15 * 60_000);
      await run();
      expect(ingest).toHaveBeenCalledTimes(13);
    });

    it("a re-armed key restarts its failure count: the next attempts are per-tick again", async () => {
      const { run, ingest } = await harness();
      at(Date.now());
      for (let i = 0; i < 3; i++) await run();
      await run(); // waiting out the 1 min
      expect(ingest).toHaveBeenCalledTimes(3);
      const newTurn = { ...finishedInfo, lastTurnEndedAt: TURN_ENDED_AT + 10_000 };
      await run(undefined, newTurn);
      expect(ingest).toHaveBeenCalledTimes(4); // count 1 of the new key
      await run(undefined, newTurn);
      expect(ingest).toHaveBeenCalledTimes(5); // count 2: still no wait
    });

    it("a new turn end re-arms the key after the give-up point", async () => {
      const { run, ingest } = await harness();
      const t0 = Date.now();
      at(t0);
      for (let i = 0; i < 3; i++) await run();
      await run(); // waiting
      expect(ingest).toHaveBeenCalledTimes(3);
      await run(undefined, { ...finishedInfo, lastTurnEndedAt: TURN_ENDED_AT + 10_000 });
      expect(ingest).toHaveBeenCalledTimes(4); // new key: no wait
    });

    it("a new verdict timestamp re-arms the key after the give-up point", async () => {
      const { task, run, ingest } = await harness();
      at(Date.now());
      for (let i = 0; i < 3; i++) await run();
      await run();
      expect(ingest).toHaveBeenCalledTimes(3);
      await run({ ...task, lastReviewVerdictAt: new Date(Date.now() - 4 * 60_000) });
      expect(ingest).toHaveBeenCalledTimes(4);
    });
  });

  it("prunes the read caches once the task is no longer latched inconclusive", async () => {
    const { app, task } = await setup();
    const session = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, task.reviewSessionId!))
      .get()!;
    const readTaskReviewFindings = vi.fn().mockResolvedValue(null);
    const info = finishedInfo as never;
    const run = () =>
      ingestLateFindings(app, {
        task,
        session,
        info,
        backend: { readTaskReviewFindings } as never,
        ingest: vi.fn(),
      });
    await run();
    await run();
    expect(readTaskReviewFindings).toHaveBeenCalledTimes(1);
    pruneLateFindingsCaches(new Set([task.id]));
    await run();
    expect(readTaskReviewFindings).toHaveBeenCalledTimes(1);
    pruneLateFindingsCaches(new Set());
    await run();
    expect(readTaskReviewFindings).toHaveBeenCalledTimes(2);
  });
});

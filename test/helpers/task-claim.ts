import { vi } from "vitest";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { SessionBackend } from "../../src/services/session-backend.js";
import { nullTaskFileReads } from "./null-task-file-reads.js";
import { inertBranchOps } from "./inert-branch-ops.js";

// Shared by the claimTask/retryTask suites (`test/services/task-claim.test.ts`,
// `task-claim-placement.test.ts`, `task-claim-retry.test.ts`), split from one
// file in #3702. Each suite keeps its own `vi.mock` calls.

// `resolveBackend` returns the WHOLE SessionBackend interface, so a fake
// remote backend has to satisfy all of it — a fake missing members would
// fail at runtime with a TypeError that reads like a product bug rather
// than a test-double gap. The members these tests never exercise are inert
// stubs; the ones they do are passed in as overrides.
export function fakeSessionBackend(overrides: Partial<SessionBackend>): SessionBackend {
  return {
    spawn: vi.fn().mockResolvedValue({}),
    liveStatus: vi.fn().mockResolvedValue({}),
    liveness: vi.fn().mockResolvedValue({}),
    restoreInfo: vi.fn().mockResolvedValue({}),
    cwdExists: vi.fn().mockResolvedValue(true),
    compareWorktreePaths: vi.fn().mockResolvedValue([]),
    terminate: vi.fn().mockResolvedValue(undefined),
    getScrollback: vi.fn().mockResolvedValue(Buffer.alloc(0)),
    getRenderedScrollback: vi.fn().mockResolvedValue(""),
    getTranscript: vi.fn().mockResolvedValue({ ok: false, status: 404, error: "not running" }),
    getUsage: vi.fn().mockResolvedValue({ ok: false, error: "no transcript" }),
    getSubagentTranscript: vi
      .fn()
      .mockResolvedValue({ ok: false, status: 404, error: "not running" }),
    listSessionProcesses: vi.fn().mockResolvedValue([]),
    uploadImage: vi.fn().mockResolvedValue({ path: "/remote/upload" }),
    uploadFile: vi.fn().mockResolvedValue({ path: "/remote/upload.bin" }),
    resolveReviewGate: vi.fn().mockResolvedValue(false),
    acknowledgeAttention: vi.fn().mockResolvedValue(false),
    prompt: vi.fn().mockResolvedValue({ ok: true, outputOffset: 0 }),
    waitOutput: vi.fn().mockResolvedValue({ notRunning: true }),
    interrupt: vi.fn().mockResolvedValue({ ok: true }),
    createWorktree: vi.fn().mockResolvedValue(null),
    checkoutBranchWorktree: vi.fn().mockResolvedValue(null),
    removeWorktree: vi.fn().mockResolvedValue(false),
    syncWorktree: vi.fn().mockResolvedValue(false),
    resumeTaskWorktree: vi.fn().mockResolvedValue(null),
    listTaskWorktreeDirs: vi.fn().mockResolvedValue([]),
    listLeftoverWorktrees: vi.fn().mockResolvedValue([]),
    removeLeftoverWorktree: vi.fn().mockResolvedValue({ removed: true }),
    stashSeed: vi.fn().mockResolvedValue(undefined),
    resolvePendingPromote: vi.fn().mockResolvedValue(false),
    removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
    pruneWorktrees: vi.fn().mockResolvedValue({ removed: [], skipped: [] }),
    clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
    deleteBranch: vi.fn().mockResolvedValue({ deleted: false, reason: "no-such-branch" }),
    ...inertBranchOps(),
    removeListedWorktree: vi.fn().mockResolvedValue({ removed: false, reason: "not-listed" }),
    pruneWorktreeMetadata: vi.fn().mockResolvedValue({ pruned: false }),
    exportWorktreeState: vi.fn().mockResolvedValue({
      ok: false,
      reason: "not-a-repo",
      error: "stub",
    }),
    listWorktrees: vi.fn().mockResolvedValue(null),
    importWorktreeState: vi.fn().mockResolvedValue({
      ok: false,
      reason: "not-a-repo",
      error: "stub",
    }),
    readTaskReviewFindings: vi.fn().mockResolvedValue(null),
    deleteTaskReviewFindings: vi.fn().mockResolvedValue(undefined),
    resolveSessionsDir: vi.fn().mockResolvedValue("/remote/sessions"),
    ...nullTaskFileReads(),
    ...overrides,
  };
}

// The one-commit fixture repo; the shared copy lives in git-fixture-repo.ts.
export { fixtureGit as git, createGitRepo } from "./git-fixture-repo.js";

type StartAgents = { agent?: string | null; reviewAgent?: string | null };

/** A person's start without `claimTask`'s own sweep, so the test can dispatch
 * the task itself and read the outcome. */
export async function markStart(app: FastifyInstance, taskId: number, opts: StartAgents = {}) {
  const { tasks } = await import("../../src/db/schema.js");
  app.db
    .update(tasks)
    .set({
      queuedAt: new Date(),
      rateLimitUntil: null,
      failureReason: null,
      dispatchFailingSince: null,
      dispatchHeld: false,
      ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
      ...(opts.reviewAgent !== undefined ? { reviewAgent: opts.reviewAgent } : {}),
    })
    .where(eq(tasks.id, taskId))
    .run();
  return { ok: true as const };
}

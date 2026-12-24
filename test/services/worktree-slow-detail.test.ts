// #4328 — a worktree create or checkout that a slow (connected) host did not
// answer in time carries the slow-host sentence, so the reply built from its
// `detail` does not say the connection was lost.
import { describe, it, expect, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const { backend } = vi.hoisted(() => ({
  backend: { createWorktree: vi.fn(), checkoutBranchWorktree: vi.fn() },
}));
vi.mock("../../src/services/session-backend.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveBackend: () => backend,
}));
vi.mock("../../src/services/host-registry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getHostRow: () => ({ name: "slowbox" }),
}));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureHostBranch: async () => ({ ok: true, value: true }),
}));

const { resolveWorktreeCwd } = await import("../../src/services/session-lifecycle-placement.js");
const { checkoutDockBranch } = await import("../../src/services/dock-branch-checkout.js");
const { HostOutcomeUnknownError, unknownOutcomeText } =
  await import("../../src/services/remote-host-errors.js");

const app = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as FastifyInstance;
const include = { copyWorktreeInclude: false };
const slow = () => new HostOutcomeUnknownError("h1", new Error("timed out"), 410_000);
const SENTENCE = "Host h1 is connected but did not answer within 410 s";

describe("outcome-unknown detail from a slow host (#4328)", () => {
  it("of a worktree create", async () => {
    backend.createWorktree.mockRejectedValue(slow());
    const res = await resolveWorktreeCwd(app, "h1", "/repo", { baseRef: "main" }, "seed", include);
    expect(res).toMatchObject({ reason: "host-outcome-unknown", detail: SENTENCE });
    expect(unknownOutcomeText("the spawn", res.detail)).toContain("was slow to answer");
  });

  it("of a branch checkout", async () => {
    backend.checkoutBranchWorktree.mockRejectedValue(slow());
    const res = await checkoutDockBranch(app, "h1", "/repo", "feat/x", include);
    expect(res).toEqual({ ok: false, reason: "outcome-unknown", detail: SENTENCE });
  });
});

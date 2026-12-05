import { describe, it, expect, vi, beforeEach } from "vitest";

// Issue #2135 — branchHasNothingToMerge for a worktree on a remote host, read
// through a mocked RemoteHostClient. The route itself is covered against a
// real repo in test/routes/internal-worktrees-tip-state.test.ts.
const mockTipState = vi.fn();
const mockGate = vi.fn();

vi.mock("../../src/services/session-live-info.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveTaskWorkerHost: () => "remote-1",
}));
vi.mock("../../src/services/host-agents.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  gateOperation: mockGate,
}));
vi.mock("../../src/services/remote-host-client.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getRemoteHostClient: () => ({ git: { worktreeTipState: mockTipState } }),
}));

const { branchHasNothingToMerge } = await import("../../src/services/task-review-end.js");
const { HostRequestError, HostUnreachableError } =
  await import("../../src/services/remote-host-client.js");

const app = {} as never;
const task = {
  id: 1,
  projectId: 1,
  sessionId: null,
  worktreePath: "/srv/projects/p/.mullion-worktrees/mullion-task-1-x",
  branchName: "mullion/task-1-x",
} as never;
const TIP = "a".repeat(40);
const emptied = {
  headSha: TIP,
  branchSha: TIP,
  operationInProgress: false,
  baseRef: "origin/main",
  filesChanged: 0,
};

describe("branchHasNothingToMerge on a remote-hosted worktree (#2135)", () => {
  beforeEach(() => {
    mockTipState.mockReset();
    mockGate.mockReset().mockResolvedValue({ ok: true });
  });

  it("is true when HEAD is the branch tip, nothing is in progress and the diff is empty", async () => {
    mockTipState.mockResolvedValue(emptied);
    expect(await branchHasNothingToMerge(app, task)).toBe(true);
    expect(mockTipState).toHaveBeenCalledWith(
      "/srv/projects/p/.mullion-worktrees/mullion-task-1-x",
      "mullion/task-1-x",
    );
  });

  it.each([
    ["a detached HEAD off the branch tip", { headSha: "b".repeat(40) }],
    ["a rebase stopped mid-way", { operationInProgress: true }],
    ["a branch that still changes files", { filesChanged: 2 }],
    ["an unresolved base", { baseRef: null, filesChanged: null }],
    ["an unreadable diff", { filesChanged: null }],
    ["a missing branch", { branchSha: null }],
    ["an unresolved HEAD and branch", { headSha: null, branchSha: null }],
    ["a partial answer with no in-progress flag", { operationInProgress: undefined }],
  ])("is false for %s", async (_label, patch) => {
    mockTipState.mockResolvedValue({ ...emptied, ...patch });
    expect(await branchHasNothingToMerge(app, task)).toBe(false);
  });

  it.each([
    ["an unreachable host", () => new HostUnreachableError("remote-1", new Error("ECONNREFUSED"))],
    ["an agent that predates the route (404)", () => new HostRequestError("remote-1", 404, "")],
    ["a rejected request (400)", () => new HostRequestError("remote-1", 400, "bad cwd")],
  ])("is false for %s", async (_label, error) => {
    mockTipState.mockRejectedValue(error());
    expect(await branchHasNothingToMerge(app, task)).toBe(false);
  });

  it("is false for a body that is not an object", async () => {
    mockTipState.mockResolvedValue(null);
    expect(await branchHasNothingToMerge(app, task)).toBe(false);
  });

  it("is false without asking when the host does not support the git routes", async () => {
    mockGate.mockResolvedValue({ ok: false, code: "unreachable", message: "down" });
    expect(await branchHasNothingToMerge(app, task)).toBe(false);
    expect(mockTipState).not.toHaveBeenCalled();
  });
});

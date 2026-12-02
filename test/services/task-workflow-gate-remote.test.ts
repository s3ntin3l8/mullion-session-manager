import { describe, it, expect, vi, beforeEach } from "vitest";

// The remote half of the gate (a task whose worktree is on another host) —
// separate from task-workflow-gate.test.ts, which drives a real local repo,
// because this one needs getRemoteHostClient mocked.
const mockResolveGitDiffStats = vi.fn();
vi.mock("../../src/services/remote-host-client.js", () => ({
  getRemoteHostClient: () => ({ git: { diffStats: mockResolveGitDiffStats } }),
}));
const headLog = (shas: string[]) => ({ ok: true, value: { value: shas.map((sha) => ({ sha })) } });
const mockResolveHostGitLog = vi.fn();
vi.mock("../../src/services/host-git.js", () => ({
  resolveHostGitLog: mockResolveHostGitLog,
}));

const { evaluateWorkflowGate } = await import("../../src/services/task-workflow-gate.js");

const task = { id: 1, worktreePath: "/remote/wt", workflowApprovedSha: null } as never;

describe("evaluateWorkflowGate on a remote host", () => {
  beforeEach(() => {
    mockResolveGitDiffStats.mockReset();
    mockResolveHostGitLog.mockReset();
    mockResolveHostGitLog.mockResolvedValue(headLog(["a".repeat(40)]));
  });

  it("is unverified when the host could not resolve a default base ref", async () => {
    // The host fell back to `git diff HEAD`, whose empty result must not read as clear.
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      stats: { workflowFiles: [] },
      baseResolved: false,
    });
    const gate = await evaluateWorkflowGate({} as never, task, "remote-1");
    expect(gate.kind).toBe("unverified");
    expect((gate as { detail: string }).detail).toContain("origin/main");
  });

  it("reads a host agent that predates baseResolved as unknown, never clear", async () => {
    // An old agent omits the key; its unresolved AUTO diffs `HEAD` and reports [].
    mockResolveGitDiffStats.mockResolvedValue({ isRepo: true, stats: { workflowFiles: [] } });
    const gate = await evaluateWorkflowGate({} as never, task, "remote-1");
    expect(gate.kind).toBe("unverified");
    expect((gate as { detail: string }).detail).toContain("update the host agent");
  });

  it("still holds an agent's non-empty workflow list when the flag is missing", async () => {
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      stats: { workflowFiles: [".github/workflows/ci.yml"] },
    });
    expect(await evaluateWorkflowGate({} as never, task, "remote-1")).toMatchObject({
      kind: "held",
      change: { files: [".github/workflows/ci.yml"] },
    });
  });

  it("is clear when the base resolved and no workflow file changed", async () => {
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      stats: { workflowFiles: [] },
      baseResolved: true,
    });
    expect(await evaluateWorkflowGate({} as never, task, "remote-1")).toEqual({ kind: "clear" });
  });

  it("is held when the base resolved and a workflow file changed", async () => {
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      stats: { workflowFiles: [".github/workflows/ci.yml"] },
      baseResolved: true,
    });
    expect(await evaluateWorkflowGate({} as never, task, "remote-1")).toEqual({
      kind: "held",
      change: { sha: "a".repeat(40), files: [".github/workflows/ci.yml"] },
    });
  });

  it("is unverified with the host-specific detail when the host cannot answer", async () => {
    mockResolveGitDiffStats.mockRejectedValue(new Error("unreachable"));
    const gate = await evaluateWorkflowGate({} as never, task, "remote-1");
    expect((gate as { detail: string }).detail).toContain("update the host agent");
  });

  describe("an approval for an earlier head", () => {
    const approvedTask = {
      id: 1,
      worktreePath: "/remote/wt",
      workflowApprovedSha: "b".repeat(40),
    } as never;
    const branchDiff = {
      isRepo: true,
      stats: { workflowFiles: [".github/workflows/ci.yml"] },
      baseResolved: true,
    };

    it("carries forward when the host verifies no workflow change since it", async () => {
      mockResolveHostGitLog.mockResolvedValue(
        headLog(["a".repeat(40), "c".repeat(40), "b".repeat(40)]),
      );
      mockResolveGitDiffStats
        .mockResolvedValueOnce(branchDiff)
        .mockResolvedValueOnce({ isRepo: true, stats: { workflowFiles: [] } });
      expect(await evaluateWorkflowGate({} as never, approvedTask, "remote-1")).toEqual({
        kind: "approved",
        sha: "a".repeat(40),
      });
      expect(mockResolveGitDiffStats).toHaveBeenLastCalledWith("/remote/wt", "b".repeat(40), {
        fresh: true,
      });
    });

    it("holds a head that does not descend from the approved commit, without diffing", async () => {
      mockResolveGitDiffStats.mockResolvedValueOnce(branchDiff);
      expect((await evaluateWorkflowGate({} as never, approvedTask, "remote-1")).kind).toBe("held");
      expect(mockResolveGitDiffStats).toHaveBeenCalledTimes(1);
    });

    it("holds when the host cannot list the workflow files since it", async () => {
      mockResolveHostGitLog.mockResolvedValue(headLog(["a".repeat(40), "b".repeat(40)]));
      mockResolveGitDiffStats
        .mockResolvedValueOnce(branchDiff)
        .mockResolvedValueOnce({ isRepo: true, stats: { files: 1 } });
      expect((await evaluateWorkflowGate({} as never, approvedTask, "remote-1")).kind).toBe("held");
    });

    it("holds when the host cannot answer", async () => {
      mockResolveHostGitLog.mockResolvedValue(headLog(["a".repeat(40), "b".repeat(40)]));
      mockResolveGitDiffStats
        .mockResolvedValueOnce(branchDiff)
        .mockRejectedValueOnce(new Error("unreachable"));
      expect((await evaluateWorkflowGate({} as never, approvedTask, "remote-1")).kind).toBe("held");
    });
  });
});

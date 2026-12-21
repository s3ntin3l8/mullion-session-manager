import { describe, it, expect, vi, beforeEach } from "vitest";

// The remote half of the gate (a task whose worktree is on another host) —
// separate from task-workflow-gate.test.ts, which drives a real local repo,
// because this one needs getRemoteHostClient mocked.
const mockResolveGitDiffStats = vi.fn();
const mockWorkflowApprovalCovers = vi.fn();
const mockWorkflowDiff = vi.fn();
vi.mock("../../src/services/remote-host-client.js", () => ({
  getRemoteHostClient: () => ({
    git: {
      diffStats: mockResolveGitDiffStats,
      workflowApprovalCovers: mockWorkflowApprovalCovers,
      workflowDiff: mockWorkflowDiff,
    },
  }),
}));
vi.mock("../../src/services/host-git.js", () => ({
  resolveHostGitLog: vi
    .fn()
    .mockResolvedValue({ ok: true, value: { value: [{ sha: "a".repeat(40) }] } }),
}));

const { evaluateWorkflowGate, readWorkflowDiff } =
  await import("../../src/services/task-workflow-gate.js");

const task = { id: 1, worktreePath: "/remote/wt", workflowApprovedSha: null } as never;
const approvedTask = {
  id: 1,
  worktreePath: "/remote/wt",
  workflowApprovedSha: "b".repeat(40),
} as never;

/** A capable agent reporting a workflow edit at head `a…a`. */
function heldOnStrictAgent(): void {
  mockResolveGitDiffStats.mockResolvedValue({
    isRepo: true,
    strictHistory: true,
    workflowFilesAgainstBase: true,
    stats: { workflowFiles: [".github/workflows/ci.yml"] },
    baseResolved: true,
  });
}

describe("evaluateWorkflowGate on a remote host", () => {
  beforeEach(() => {
    mockResolveGitDiffStats.mockReset();
    mockWorkflowApprovalCovers.mockReset();
  });

  it("is unverified when the host could not resolve a default base ref", async () => {
    // The host fell back to `git diff HEAD`, whose empty result must not read as clear.
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      strictHistory: true,
      stats: { workflowFiles: [] },
      baseResolved: false,
    });
    const gate = await evaluateWorkflowGate({} as never, task, "remote-1");
    expect(gate.kind).toBe("unverified");
    expect((gate as { detail: string }).detail).toContain("origin/main");
  });

  it("reads a host agent that predates baseResolved as unknown, never clear", async () => {
    // An old agent omits the key; its unresolved AUTO diffs `HEAD` and reports [].
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      strictHistory: true,
      stats: { workflowFiles: [] },
    });
    const gate = await evaluateWorkflowGate({} as never, task, "remote-1");
    expect(gate.kind).toBe("unverified");
    expect((gate as { detail: string }).detail).toContain("update the host agent");
  });

  it("still holds an agent's non-empty workflow list when baseResolved is missing", async () => {
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      strictHistory: true,
      workflowFilesAgainstBase: true,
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
      strictHistory: true,
      workflowFilesAgainstBase: true,
      stats: { workflowFiles: [] },
      baseResolved: true,
    });
    expect(await evaluateWorkflowGate({} as never, task, "remote-1")).toEqual({ kind: "clear" });
  });

  it("is held when the base resolved and a workflow file changed", async () => {
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      strictHistory: true,
      workflowFilesAgainstBase: true,
      stats: { workflowFiles: [".github/workflows/ci.yml"] },
      baseResolved: true,
    });
    expect(await evaluateWorkflowGate({} as never, task, "remote-1")).toEqual({
      kind: "held",
      change: { sha: "a".repeat(40), files: [".github/workflows/ci.yml"] },
    });
  });

  it("reads a non-empty listing from an agent without workflowFilesAgainstBase as unverified", async () => {
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      strictHistory: true,
      fetched: true,
      stats: { workflowFiles: [".github/workflows/ci.yml"] },
      baseResolved: true,
    });
    const gate = await evaluateWorkflowGate({} as never, task, "remote-1");
    expect(gate.kind).toBe("unverified");
    expect((gate as { detail: string }).detail).toContain("update the host agent");
  });

  it("still holds a non-empty listing when fetch failed even without workflowFilesAgainstBase", async () => {
    const warn = vi.fn();
    mockResolveGitDiffStats.mockResolvedValue({
      isRepo: true,
      strictHistory: true,
      fetched: false,
      stats: { workflowFiles: [".github/workflows/ci.yml"] },
      baseResolved: true,
    });
    expect(await evaluateWorkflowGate({ log: { warn } } as never, task, "remote-1")).toEqual({
      kind: "held",
      change: { sha: "a".repeat(40), files: [".github/workflows/ci.yml"] },
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("is unverified with the host-specific detail when the host cannot answer", async () => {
    mockResolveGitDiffStats.mockRejectedValue(new Error("unreachable"));
    const gate = await evaluateWorkflowGate({} as never, task, "remote-1");
    expect((gate as { detail: string }).detail).toContain("update the host agent");
  });

  it.each([
    ["an empty", []],
    ["a non-empty", [".github/workflows/ci.yml"]],
  ])(
    "reads %s listing from an agent without strict history reads as unverified (#3717)",
    async (_label, workflowFiles) => {
      // An older agent honors replace refs/grafts/commit-graph: a forged .git
      // could hide or understate the edit, so neither clear nor held.
      mockResolveGitDiffStats.mockResolvedValue({
        isRepo: true,
        stats: { workflowFiles },
        baseResolved: true,
      });
      const gate = await evaluateWorkflowGate({} as never, approvedTask, "remote-1");
      expect(gate.kind).toBe("unverified");
      expect((gate as { detail: string }).detail).toContain("update the host agent");
      // Never even asks for a carry-forward from such an agent.
      expect(mockWorkflowApprovalCovers).not.toHaveBeenCalled();
    },
  );

  it("carries an approval forward when the capable agent verifies the change is unchanged", async () => {
    heldOnStrictAgent();
    mockWorkflowApprovalCovers.mockResolvedValue({ covers: true });
    expect(await evaluateWorkflowGate({} as never, approvedTask, "remote-1")).toEqual({
      kind: "approved",
      sha: "a".repeat(40),
    });
    expect(mockWorkflowApprovalCovers).toHaveBeenCalledWith(
      "/remote/wt",
      "b".repeat(40),
      "a".repeat(40),
    );
  });

  it.each([
    [
      "the agent says it does not cover",
      () => mockWorkflowApprovalCovers.mockResolvedValue({ covers: false }),
    ],
    [
      "an older agent 404s the route",
      () => mockWorkflowApprovalCovers.mockRejectedValue(new Error("404")),
    ],
    ["the answer has no covers key", () => mockWorkflowApprovalCovers.mockResolvedValue({})],
    [
      "covers is not literally true",
      () => mockWorkflowApprovalCovers.mockResolvedValue({ covers: "true" }),
    ],
  ])("holds an earlier head's approval when %s", async (_label, arrange) => {
    heldOnStrictAgent();
    arrange();
    expect((await evaluateWorkflowGate({} as never, approvedTask, "remote-1")).kind).toBe("held");
  });

  describe("the default branch's workflow changes", () => {
    const strictEmpty = {
      isRepo: true,
      strictHistory: true,
      stats: { workflowFiles: [] },
      baseResolved: true,
    };

    it("asks the agent to fetch, and reports a behind branch whose base changed workflows", async () => {
      mockResolveGitDiffStats.mockResolvedValue({
        ...strictEmpty,
        fetched: true,
        baseRef: "origin/main",
        upstreamWorkflowFiles: [".github/workflows/ci.yml"],
      });
      expect(
        await evaluateWorkflowGate({ log: { warn: vi.fn() } } as never, task, "remote-1"),
      ).toEqual({
        kind: "behind-workflows",
        base: "origin/main",
        files: [".github/workflows/ci.yml"],
      });
      expect(mockResolveGitDiffStats).toHaveBeenCalledWith("/remote/wt", "AUTO", {
        fresh: true,
        fetch: true,
      });
    });

    const branchTask = { ...(task as object), branchName: "mullion/task-1" } as never;
    const behind = {
      ...strictEmpty,
      fetched: true,
      baseRef: "origin/main",
      upstreamWorkflowFiles: [".github/workflows/ci.yml"],
    };

    it("asks the agent whether the branch is on origin, and rebases only when it is not", async () => {
      mockResolveGitDiffStats.mockResolvedValue({ ...behind, branchOnOrigin: false });
      expect(
        (await evaluateWorkflowGate({ log: { warn: vi.fn() } } as never, branchTask, "remote-1"))
          .kind,
      ).toBe("behind-workflows");
      expect(mockResolveGitDiffStats).toHaveBeenCalledWith("/remote/wt", "AUTO", {
        fresh: true,
        fetch: true,
        branch: "mullion/task-1",
      });
    });

    it("is clear for a branch already on origin, or from an agent that cannot say", async () => {
      mockResolveGitDiffStats.mockResolvedValue({ ...behind, branchOnOrigin: true });
      expect(await evaluateWorkflowGate({} as never, branchTask, "remote-1")).toEqual({
        kind: "clear",
      });
      mockResolveGitDiffStats.mockResolvedValue(behind);
      expect(await evaluateWorkflowGate({} as never, branchTask, "remote-1")).toEqual({
        kind: "clear",
      });
    });

    it("is clear when the agent could not tell (omitted branchOnOrigin) for a branch with a delta", async () => {
      const { branchOnOrigin: _omit, ...unknown } = { ...behind, branchOnOrigin: undefined };
      mockResolveGitDiffStats.mockResolvedValue(unknown);
      expect(await evaluateWorkflowGate({} as never, branchTask, "remote-1")).toEqual({
        kind: "clear",
      });
    });

    it("is clear when the agent's fetch failed, whatever upstream files it reports", async () => {
      mockResolveGitDiffStats.mockResolvedValue({ ...behind, fetched: false });
      expect(
        await evaluateWorkflowGate({ log: { warn: vi.fn() } } as never, task, "remote-1"),
      ).toEqual({ kind: "clear" });
    });

    it("is clear when the base changed no workflow", async () => {
      mockResolveGitDiffStats.mockResolvedValue({
        ...strictEmpty,
        fetched: true,
        baseRef: "origin/main",
        upstreamWorkflowFiles: [],
      });
      expect(await evaluateWorkflowGate({} as never, task, "remote-1")).toEqual({ kind: "clear" });
    });

    it("keeps today's behaviour against an agent that does not report the upstream side", async () => {
      mockResolveGitDiffStats.mockResolvedValue(strictEmpty);
      expect(await evaluateWorkflowGate({} as never, task, "remote-1")).toEqual({ kind: "clear" });
    });

    it("logs a failed fetch on the agent and still gates on the cached ref", async () => {
      const warn = vi.fn();
      mockResolveGitDiffStats.mockResolvedValue({ ...strictEmpty, fetched: false });
      expect(await evaluateWorkflowGate({ log: { warn } } as never, task, "remote-1")).toEqual({
        kind: "clear",
      });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("a branch's own workflow edit is still held, whatever the upstream side says", async () => {
      mockResolveGitDiffStats.mockResolvedValue({
        isRepo: true,
        strictHistory: true,
        workflowFilesAgainstBase: true,
        stats: { workflowFiles: [".github/workflows/own.yml"] },
        baseResolved: true,
        baseRef: "origin/main",
      });
      expect((await evaluateWorkflowGate({} as never, task, "remote-1")).kind).toBe("held");
    });
  });
});

describe("readWorkflowDiff on a remote host", () => {
  const app = { log: { warn: vi.fn() } } as never;
  const read = () => readWorkflowDiff(app, "/remote/wt", "remote-1", "a".repeat(40));

  it("returns the host's patch, and null when it has none or cannot be asked", async () => {
    mockWorkflowDiff.mockResolvedValueOnce({ patch: "+name: ci" });
    expect(await read()).toEqual({ patch: "+name: ci", truncated: false });
    mockWorkflowDiff.mockResolvedValueOnce({ patch: null });
    expect(await read()).toBeNull();
    // An agent build without the route answers 404.
    mockWorkflowDiff.mockRejectedValueOnce(new Error("404"));
    expect(await read()).toBeNull();
  });
});

// The unpushed-head hold fetches the PR branch over git, so it needs a token
// that carries Contents, not the API read token.
import { describe, it, expect, vi } from "vitest";

const resolveGitHubToken = vi.fn().mockResolvedValue("ghs_git");
const fetchHostBranch = vi.fn().mockResolvedValue({ ok: false, reason: "unreachable" });

vi.mock("../../src/services/github-integration.js", () => ({ resolveGitHubToken }));
vi.mock("../../src/services/host-git.js", () => ({
  fetchHostBranch,
  resolveRepoRef: vi.fn().mockResolvedValue({ owner: "acme", repo: "widgets" }),
  inspectHostHeadDivergence: vi.fn(),
  adoptHostRemoteHead: vi.fn(),
  pushHostBranch: vi.fn(),
}));
vi.mock("../../src/services/task-worktree-ahead.js", () => ({
  worktreeAheadOfPr: vi.fn().mockResolvedValue({ tip: "local", carriesCommits: false }),
}));
vi.mock("../../src/services/session-live-info.js", () => ({
  resolveTaskWorkerHost: () => "local",
}));
vi.mock("../../src/services/task-store.js", () => ({ getProjectById: () => ({ id: 1 }) }));

const { holdForUnpushedHead } = await import("../../src/services/task-unpushed-hold.js");

describe("holdForUnpushedHead: the branch fetch", () => {
  it("uses a git-read token", async () => {
    const app = { log: { warn: vi.fn(), info: vi.fn() } };
    const task = { id: 1, projectId: 1, worktreePath: "/w", branchName: "b", reviewingAt: null };

    // Only the fetch is under test: what the hold does next needs a database.
    await holdForUnpushedHead(app as never, task as never, "head", 0, {} as never).catch(() => {});

    expect(resolveGitHubToken).toHaveBeenCalledWith(app, expect.anything(), "git-read");
    expect(fetchHostBranch).toHaveBeenCalledWith(app, "local", "/w", "b", "ghs_git");
  });
});

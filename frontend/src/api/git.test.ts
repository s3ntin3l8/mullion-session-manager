// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitApi } from "./git.js";

afterEach(() => vi.unstubAllGlobals());

function stubFetch() {
  const fetchMock = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return () => {
    const call = fetchMock.mock.calls.at(-1)!;
    return { url: String(call[0]), method: (call[1] as RequestInit | undefined)?.method };
  };
}

describe("session-scoped git requests", () => {
  it("pulls an explicit host checkout", async () => {
    const last = stubFetch();
    await gitApi.postProjectGitPull(4, { hostId: "host / two" });
    expect(last()).toEqual({
      url: "/api/projects/4/git-pull?hostId=host%20%2F%20two",
      method: "POST",
    });
    await gitApi.postProjectGitPull(4);
    expect(last().url).toBe("/api/projects/4/git-pull");
  });
  it("adds sessionId only when a session checkout is named", async () => {
    const last = stubFetch();
    await gitApi.getProjectGitStatus(4);
    expect(last().url).toBe("/api/projects/4/git-status");
    await gitApi.getProjectGitStatus(4, { fresh: true }, { sessionId: 9 });
    expect(last().url).toBe("/api/projects/4/git-status?fresh=1&sessionId=9");
    await gitApi.postProjectGitFetch(4);
    expect(last().url).toBe("/api/projects/4/git-fetch");
    await gitApi.postProjectGitFetch(4, { sessionId: 9 });
    expect(last()).toEqual({ url: "/api/projects/4/git-fetch?sessionId=9", method: "POST" });
    await gitApi.postProjectGitPull(4, { sessionId: 9 });
    expect(last().url).toBe("/api/projects/4/git-pull?sessionId=9");
  });

  it("diffs by project or by session, never both", async () => {
    const last = stubFetch();
    await gitApi.getProjectGitFileDiff(4, "a b.ts");
    expect(last().url).toBe("/api/projects/git-file-diff?projectId=4&path=a%20b.ts");
    await gitApi.getProjectGitFileDiff(4, "a.ts", { sessionId: 9 });
    expect(last().url).toBe("/api/projects/git-file-diff?sessionId=9&path=a.ts");
  });

  it("adds hostId to every per-project request that is given a host checkout", async () => {
    const last = stubFetch();
    const target = { hostId: "mac" };
    const calls: [() => Promise<unknown>, string][] = [
      [() => gitApi.getProjectGitLog(4, {}, target), "git-log?hostId=mac"],
      [
        () => gitApi.getProjectGitCommit(4, "abc", "/w", target),
        "git-commit/abc?cwd=%2Fw&hostId=mac",
      ],
      [
        () => gitApi.getProjectGitCommitFile(4, "abc", "a", undefined, target),
        "git-commit/abc/file?path=a&hostId=mac",
      ],
      [
        () => gitApi.getProjectGitStatus(4, { fresh: true }, target),
        "git-status?fresh=1&hostId=mac",
      ],
      [() => gitApi.getProjectGitBranches(4, true, target), "git-branches?detail=1&hostId=mac"],
      [() => gitApi.postProjectGitFetch(4, target), "git-fetch?hostId=mac"],
      [() => gitApi.postProjectGitHealth(4, target), "git-health?hostId=mac"],
      [() => gitApi.postProjectGitRepair(4, {}, target), "git-repair?hostId=mac"],
      [() => gitApi.checkoutProjectGitBranch(4, "b", target), "git-checkout?hostId=mac"],
      [
        () => gitApi.createProjectGitBranch(4, { name: "b", from: "main" }, target),
        "git-branch-create?hostId=mac",
      ],
      [() => gitApi.rebaseProjectGitBranch(4, undefined, target), "git-rebase?hostId=mac"],
      [() => gitApi.pullProjectGitBranch(4, "b", target), "git-branch-pull?hostId=mac"],
      [() => gitApi.deleteProjectGitBranch(4, "b", false, target), "git-branch-delete?hostId=mac"],
      [() => gitApi.getProjectGitBranch(4, "b", target), "git-branch?name=b&hostId=mac"],
      [() => gitApi.pruneProjectGitBranches(4, {}, target), "git-branch-prune?hostId=mac"],
      [
        () => gitApi.removeProjectGitWorktree(4, "/w", false, undefined, target),
        "git-worktree-remove?hostId=mac",
      ],
      [() => gitApi.pruneProjectGitWorktrees(4, target), "git-worktree-prune?hostId=mac"],
    ];
    for (const [call, path] of calls) {
      await call();
      expect(last().url).toBe(`/api/projects/4/${path}`);
    }
    await gitApi.getProjectGitFileDiff(4, "a.ts", target);
    expect(last().url).toBe("/api/projects/git-file-diff?projectId=4&path=a.ts&hostId=mac");
  });
});

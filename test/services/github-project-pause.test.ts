import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const resolveGitHubToken = vi.fn(async () => "scoped-token");
vi.mock("../../src/services/github-integration.js", () => ({ resolveGitHubToken }));
vi.mock("../../src/services/host-git.js", () => ({
  resolveRepoRef: async () => ({ owner: "o", repo: "r" }),
}));

const { isProjectGitHubPaused } = await import("../../src/services/github-project-pause.js");
const { recordGitHubRateLimit, resetGitHubRateLimitForTests } =
  await import("../../src/services/github-fetch.js");

const app = {} as FastifyInstance;
const project = { cwd: "/tmp/p", hostId: "local" };

describe("isProjectGitHubPaused", () => {
  beforeEach(() => {
    resetGitHubRateLimitForTests();
    resolveGitHubToken.mockClear();
  });

  it("checks the credential of the scope the sweep is about to use", async () => {
    recordGitHubRateLimit("Bearer scoped-token", Date.now() + 60_000, "core");

    await expect(isProjectGitHubPaused(app, project, "read")).resolves.toBe(true);
    expect(resolveGitHubToken).toHaveBeenLastCalledWith(app, { owner: "o", repo: "r" }, "read");
    await isProjectGitHubPaused(app, project);
    expect(resolveGitHubToken).toHaveBeenLastCalledWith(app, { owner: "o", repo: "r" }, "write");
  });
});

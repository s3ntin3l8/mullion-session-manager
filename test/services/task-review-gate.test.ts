// `resolveReviewCi` with `taskMaster.reviewDuringCi` on and off (#4161). The
// dispatch passes that call it are covered in the reconciler suites.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import type * as GitHub from "../../src/services/github.js";
import { resolveReviewCi } from "../../src/services/task-review-gate.js";

const mocks = vi.hoisted(() => ({ pr: vi.fn(), runs: vi.fn() }));
vi.mock("../../src/services/host-git.js", () => ({
  resolveRepoRef: async () => ({ owner: "o", repo: "r" }),
}));
vi.mock("../../src/services/github-integration.js", () => ({
  resolveGitHubToken: async () => "tok",
}));
vi.mock("../../src/services/github-write.js", () => ({ getPullRequestByNumber: mocks.pr }));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GitHub>()),
  fetchRunsForHeadChecked: mocks.runs,
}));

const NOW = 1_000_000_000;
const run = (status: string, conclusion: string | null) => ({
  name: "CI",
  status,
  conclusion,
  htmlUrl: "https://x/1",
  headSha: "sha1",
});

const resolve = (duringCi: boolean) =>
  resolveReviewCi(
    { log: { warn: vi.fn() } } as unknown as FastifyInstance,
    { id: 1, prNumber: 9, reviewingAt: new Date(NOW) } as Parameters<typeof resolveReviewCi>[1],
    {} as Parameters<typeof resolveReviewCi>[2],
    15,
    NOW,
    duringCi,
  );

beforeEach(() => {
  mocks.pr.mockReset().mockResolvedValue({
    headSha: "sha1",
    baseRef: "main",
    mergeable: true,
    mergeableState: "blocked",
    state: "open",
  });
  mocks.runs.mockReset().mockResolvedValue({ ok: true, runs: [] });
});

describe("resolveReviewCi — review during CI (#4161)", () => {
  it.each([
    ["is running", { ok: true, runs: [run("queued", null)] }, "in_progress", "still running"],
    ["has not started", { ok: true, runs: [] }, null, "no CI checks had started"],
    ["cannot be read", { ok: false, runs: [] }, null, "could not be read"],
  ])("when CI %s: on proceeds with a note, off waits", async (_t, lookup, status, note) => {
    mocks.runs.mockResolvedValue(lookup);

    expect(await resolve(true)).toMatchObject({
      headSha: "sha1",
      status,
      note: expect.stringContaining(note),
    });
    expect(await resolve(false)).toBe("wait");
  });

  it.each([true, false])("passes a finished result through (setting %s)", async (duringCi) => {
    mocks.runs.mockResolvedValue({ ok: true, runs: [run("completed", "failure")] });

    const ci = await resolve(duringCi);

    expect(ci).toMatchObject({ headSha: "sha1", status: "failure" });
    expect(ci).not.toHaveProperty("note");
  });

  it.each([true, false])("keeps the conflict hold (setting %s)", async (duringCi) => {
    mocks.pr.mockResolvedValue({ headSha: "sha1", baseRef: "main", mergeableState: "dirty" });

    expect(await resolve(duringCi)).toEqual({ conflict: { baseRef: "main" } });
  });

  it.each([true, false])("keeps the mergeability wait (setting %s)", async (duringCi) => {
    mocks.pr.mockResolvedValue({ headSha: "sha1", mergeable: null, mergeableState: "unknown" });

    expect(await resolve(duringCi)).toBe("wait");
  });
});

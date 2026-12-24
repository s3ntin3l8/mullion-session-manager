// The merge check on a remote host (#4352): whatever an agent cannot answer
// is `unknown`.
import { describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const mockViaRemote = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/host-git.js", () => ({ viaRemote: mockViaRemote }));
vi.mock("../../src/services/task-rebase-ancestry.js", () => ({
  readBranchTip: async () => "a".repeat(40),
}));

const { checkTaskBranchMergesIntoBase } = await import("../../src/services/task-base-conflict.js");

const app = { log: { warn: vi.fn() } } as unknown as FastifyInstance;
const task = { id: 1, worktreePath: "/wt", branchName: "b" };
const check = () => checkTaskBranchMergesIntoBase(app, task, "host-2");
const conflicts = { state: "conflicts", baseRef: "origin/main", paths: ["x"] };

describe("checkTaskBranchMergesIntoBase on a remote host", () => {
  it.each([{ state: "clean" }, conflicts])("passes on the agent's $state", async (merge) => {
    mockViaRemote.mockResolvedValue({ ok: true, value: { merge } });
    await expect(check()).resolves.toEqual(merge);
  });

  it.each([
    ["an older agent", { ok: true, value: { baseRef: "origin/main", contained: false } }],
    ["an unreachable host", { ok: false, reason: "unreachable" }],
  ])("is unknown for %s", async (_name, answer) => {
    mockViaRemote.mockResolvedValue(answer);
    await expect(check()).resolves.toEqual({ state: "unknown" });
  });

  it("is unknown when the call throws", async () => {
    mockViaRemote.mockRejectedValue(new Error("boom"));
    await expect(check()).resolves.toEqual({ state: "unknown" });
  });
});

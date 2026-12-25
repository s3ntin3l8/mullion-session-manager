// #4490 — a new `Priority: high` proposal is announced once.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";

const notify = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../../src/services/push-delivery.js", () => ({
  notifyTaskNeedsAttention: notify,
}));

const { announceHighProposal } = await import("../../src/services/task-proposal-notify.js");

function appWithRow(proposalState: string | null) {
  const get = () => ({ id: 5, proposalState });
  return {
    db: { select: () => ({ from: () => ({ where: () => ({ get }) }) }) },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
}

const high = { number: 1, body: "Priority: high" };

describe("announceHighProposal", () => {
  beforeEach(() => notify.mockClear());

  it("says that a new proposal is high priority", () => {
    announceHighProposal(appWithRow("proposed"), 1, high, undefined);
    expect(notify).toHaveBeenCalledWith(
      expect.anything(),
      5,
      "Task #5: a high priority proposal needs your approval",
    );
  });

  it("says nothing for another priority, a later sighting or an approved one", () => {
    announceHighProposal(appWithRow("proposed"), 1, { number: 1, body: "x" }, undefined);
    announceHighProposal(appWithRow("proposed"), 1, high, "Priority: high");
    announceHighProposal(appWithRow("approved"), 1, high, undefined);
    expect(notify).not.toHaveBeenCalled();
  });
});

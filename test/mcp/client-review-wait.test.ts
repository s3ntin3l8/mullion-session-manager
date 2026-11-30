import { describe, it, expect, vi } from "vitest";
import { MullionClient } from "../../src/mcp/client.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";

describe("MullionClient.waitForReview", () => {
  it("waitForReview sends reviews.wait with a socket timeout past the wait, and the signal", async () => {
    const client = new MullionClient({ MULLION_SOCKET_PATH: "/nonexistent.sock" });
    const spy = vi.spyOn(client, "controlRequest").mockResolvedValue({ state: "pending" });
    const signal = new AbortController().signal;
    await client.waitForReview({ runId: "run_1", prNumber: 3, timeoutMs: 1_000, signal });
    expect(spy).toHaveBeenLastCalledWith(
      "reviews.wait",
      { runId: "run_1", prNumber: 3, timeoutMs: 1_000 },
      16_000,
      { signal },
    );
    await client.waitForReview({ prNumber: 3, repo: "a/b", branch: "x" });
    expect(spy).toHaveBeenLastCalledWith(
      "reviews.wait",
      { prNumber: 3, repo: "a/b", branch: "x" },
      615_000,
    );
  });

  it("waitForReview retries with MULLION_SESSION_ID after the no-pin 400", async () => {
    const client = new MullionClient({
      MULLION_SOCKET_PATH: "/nonexistent.sock",
      MULLION_SESSION_ID: "42",
    });
    const signal = new AbortController().signal;
    const spy = vi
      .spyOn(client, "controlRequest")
      .mockRejectedValueOnce(new MullionSocketError(400, "'sessionId' is required"))
      .mockResolvedValue({ state: "landed" });
    await expect(client.waitForReview({ runId: "r", timeoutMs: 1_000, signal })).resolves.toEqual({
      state: "landed",
    });
    expect(spy).toHaveBeenLastCalledWith(
      "reviews.wait",
      { runId: "r", timeoutMs: 1_000, sessionId: "42" },
      16_000,
      { signal },
    );
  });
});

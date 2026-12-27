import { describe, it, expect } from "vitest";
import { waitUntil } from "./wait-until.js";

describe("waitUntil (#1782)", () => {
  it("resolves when the condition becomes true later", async () => {
    let ready = false;
    setTimeout(() => (ready = true), 20);
    await waitUntil(() => ready);
    expect(ready).toBe(true);
  });

  it("accepts an async check and awaits its answer", async () => {
    let calls = 0;
    await waitUntil(async () => ++calls === 3);
    expect(calls).toBe(3);
  });

  it("does a last check at the deadline", async () => {
    let calls = 0;
    // A zero timeout expires on the first turn, so only the last check can pass.
    await waitUntil(() => ++calls === 2, 0);
    expect(calls).toBe(2);
  });

  it("rejects with the timeout in the message", async () => {
    await expect(waitUntil(() => false, 25)).rejects.toThrow(
      "condition never became true within 25ms",
    );
  });
});

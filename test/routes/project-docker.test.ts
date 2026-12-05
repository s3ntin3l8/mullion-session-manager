import { describe, it, expect } from "vitest";
import { createKeyedLock } from "../../src/routes/project-docker.js";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Issue #1182 — createKeyedLock is the actual mutex startStackSession
// wraps its check-then-create in. Tested directly, with fully controlled
// promises, rather than only through two racing `app.inject()` calls
// (the "two CONCURRENT stack actions..." test in projects-docker-actions.test.ts): the real race
// window this closes is a single-microtask-wide gap in a
// synchronous-SQLite codebase, and Hermes review on PR #1182 found that
// window doesn't reliably get hit by two HTTP-level requests under
// `Promise.all` — on one host, that test passed even with the fix fully
// reverted, because the two requests simply never interleaved. These
// tests can't have that problem: they control every scheduling point
// directly, so they fail deterministically if createKeyedLock's
// serialization guarantee ever regresses, on any host.
describe("createKeyedLock (issue #1182)", () => {
  it("serializes two calls for the same key — the second's fn does not start until the first's fn has settled", async () => {
    const withLock = createKeyedLock();
    const order: string[] = [];
    const gate = deferred<void>();

    const callA = withLock("k", async () => {
      order.push("a-start");
      await gate.promise;
      order.push("a-end");
      return "a";
    });

    // Let callA's fn actually begin (it's scheduled via a promise chain,
    // not invoked synchronously) before starting callB, so the assertion
    // below proves callB's fn genuinely waits — not merely "hasn't been
    // scheduled yet regardless of the lock".
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["a-start"]);

    const callB = withLock("k", async () => {
      order.push("b-start");
      return "b";
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["a-start"]); // b's fn has NOT started — a still holds the lock

    gate.resolve();
    expect(await callA).toBe("a");
    expect(await callB).toBe("b");
    expect(order).toEqual(["a-start", "a-end", "b-start"]);
  });

  it("runs calls for DIFFERENT keys concurrently, not serialized", async () => {
    const withLock = createKeyedLock();
    const order: string[] = [];
    const gate = deferred<void>();

    const callA = withLock("key-a", async () => {
      order.push("a-start");
      await gate.promise;
      order.push("a-end");
    });
    const callB = withLock("key-b", async () => {
      order.push("b-start");
      order.push("b-end");
    });

    await callB;
    // b ran to completion without ever waiting on a's still-pending gate.
    expect(order).toEqual(["a-start", "b-start", "b-end"]);

    gate.resolve();
    await callA;
    expect(order).toEqual(["a-start", "b-start", "b-end", "a-end"]);
  });

  it("a rejected call does not wedge the lock for the next caller of the same key", async () => {
    const withLock = createKeyedLock();

    const failing = withLock("k", async () => {
      throw new Error("boom");
    });
    await expect(failing).rejects.toThrow("boom");

    const next = await withLock("k", async () => "ok");
    expect(next).toBe("ok");
  });

  it("the second caller's fn genuinely re-runs — it is not handed the first caller's result", async () => {
    const withLock = createKeyedLock();
    let calls = 0;

    const a = await withLock("k", async () => {
      calls++;
      return calls;
    });
    const b = await withLock("k", async () => {
      calls++;
      return calls;
    });

    expect(a).toBe(1);
    // A coalescing cache (the shape git-status.ts/docker-service-detect.ts
    // use elsewhere) would have handed b the SAME result as a — 1, not 2 —
    // which is exactly wrong for startStackSession's `reused: true` contract.
    expect(b).toBe(2);
  });
});

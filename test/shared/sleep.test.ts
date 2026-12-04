import { afterEach, describe, expect, it, vi } from "vitest";
import { sleep, sleepUnref } from "../../src/shared/sleep.js";

describe("sleep / sleepUnref (#3693)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The two variants differ ONLY in whether the timer holds the event loop —
  // the property a merge into one helper would silently lose.
  it("sleep keeps its timer referenced", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    await sleep(1);
    const timer = spy.mock.results[0]!.value as NodeJS.Timeout;
    expect(spy.mock.calls[0]![1]).toBe(1);
    expect(timer.hasRef()).toBe(true);
  });

  it("sleepUnref unrefs its timer", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    await sleepUnref(1);
    const timer = spy.mock.results[0]!.value as NodeJS.Timeout;
    expect(spy.mock.calls[0]![1]).toBe(1);
    expect(timer.hasRef()).toBe(false);
  });
});

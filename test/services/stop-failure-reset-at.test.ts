// #4609 — `resetAt`: the reset instant the host that read the limit resolved.
import { describe, expect, it } from "vitest";
import { parseHookMessage } from "../../src/services/hook-protocol.js";
import {
  parseStopFailureReset,
  readStopFailureResetAt,
} from "../../src/services/rate-limit-reset.js";

const AT = Date.parse("2030-01-01T10:00:00.000Z");
const TEXT = "usage limit reached; try again at 2030-01-01T20:00:00.000Z";

const parse = (resetAt: unknown) => {
  const result = parseHookMessage(JSON.stringify({ kind: "stop_failure", error: TEXT, resetAt }));
  if (!result.ok || result.message.kind !== "stop_failure") throw new Error("rejected");
  return result.message.resetAt;
};

describe("stop_failure resetAt", () => {
  it("is kept when it is a zoned ISO instant", () => {
    expect(parse("2030-01-01T12:00:00.000Z")).toBe("2030-01-01T12:00:00.000Z");
    expect(parse("2030-01-01T14:00:00+02:00")).toBe("2030-01-01T14:00:00+02:00");
  });

  it("is dropped, keeping the message, when malformed or zoneless", () => {
    for (const bad of [123, "soon", "2030-01-01T12:00:00", "2030-99-01T12:00:00Z", undefined]) {
      expect(parse(bad)).toBeUndefined();
    }
  });

  it("is preferred over the text", () => {
    const reset = parseStopFailureReset({
      message: TEXT,
      resetAt: "2030-01-01T12:00:00.000Z",
      at: AT,
    });
    expect(reset?.toISOString()).toBe("2030-01-01T12:00:00.000Z");
  });

  it("falls back to the text when absent, unreadable or before the event", () => {
    for (const resetAt of [null, "soon", "2030-01-01T12:00:00", "2029-01-01T00:00:00.000Z"]) {
      const reset = parseStopFailureReset({ message: TEXT, resetAt, at: AT });
      expect(reset?.toISOString()).toBe("2030-01-01T20:00:00.000Z");
    }
  });

  it("is read from a stored payload only as a string", () => {
    expect(readStopFailureResetAt({ resetAt: "x" })).toBe("x");
    expect(readStopFailureResetAt({ resetAt: 5 })).toBeNull();
    expect(readStopFailureResetAt(null)).toBeNull();
  });
});

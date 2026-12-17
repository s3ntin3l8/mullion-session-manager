import { describe, it, expect, vi } from "vitest";
import { runCommand } from "../../src/cli/core.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

describe("session --exit-status (issue #3989)", () => {
  async function code(argv: string[], result: unknown) {
    const client = fakeClient({ request: vi.fn(async () => result) });
    return runCommand(argv, { client, io: fakeIo() });
  }

  it("keeps exit 0 when the flag is absent, including a timeout", async () => {
    expect(await code(["session", "wait", "7"], { status: "failed", timedOut: true })).toBe(0);
  });

  it("maps session wait outcomes from severity, not status", async () => {
    const flag = ["session", "wait", "7", "--exit-status"];
    expect(await code(flag, { status: "finished", severity: "done" })).toBe(0);
    expect(await code(flag, { status: "api_error", severity: "failed" })).toBe(3);
    expect(await code(flag, { status: "awaiting_permission", severity: "blocked" })).toBe(4);
    expect(await code(flag, { status: "needs_input", severity: "waiting" })).toBe(4);
    expect(await code(flag, { status: "working", severity: "busy", timedOut: true })).toBe(5);
    expect(await code(flag, { status: "exited", severity: "gone" })).toBe(6);
  });

  it("maps session wait-output outcomes", async () => {
    const flag = ["session", "wait-output", "7", "ready", "--exit-status"];
    expect(await code(flag, { matched: true, text: "ready" })).toBe(0);
    expect(await code(flag, { timedOut: true })).toBe(5);
    expect(await code(flag, { gone: true })).toBe(6);
  });

  it("maps the nested wait on session prompt --wait", async () => {
    const flag = ["session", "prompt", "7", "go", "--wait", "--exit-status"];
    expect(
      await code(flag, { delivered: true, wait: { status: "finished", severity: "done" } }),
    ).toBe(0);
    expect(
      await code(flag, { delivered: true, wait: { status: "api_error", severity: "failed" } }),
    ).toBe(3);
    expect(
      await code(flag, { delivered: true, wait: { status: "needs_input", severity: "waiting" } }),
    ).toBe(4);
    expect(await code(flag, { delivered: true, wait: { status: "working", timedOut: true } })).toBe(
      5,
    );
    expect(
      await code(flag, { delivered: true, wait: { status: "exited", severity: "gone" } }),
    ).toBe(6);
    expect(
      await code(flag, { delivered: true, wait: { error: "timed out internally", status: 500 } }),
    ).toBe(1);
  });

  it("rejects --exit-status on prompt without --wait", async () => {
    expect(await code(["session", "prompt", "7", "go", "--exit-status"], { delivered: true })).toBe(
      2,
    );
  });
});

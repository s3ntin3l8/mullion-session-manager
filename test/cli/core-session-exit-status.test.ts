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

  it("maps session wait outcomes", async () => {
    const flag = ["session", "wait", "7", "--exit-status"];
    expect(await code(flag, { status: "done", severity: "idle" })).toBe(0);
    expect(await code(flag, { status: "failed", severity: "error" })).toBe(3);
    expect(await code(flag, { status: "running", severity: "blocked" })).toBe(4);
    expect(await code(flag, { status: "running", severity: "waiting" })).toBe(4);
    expect(await code(flag, { status: "running", timedOut: true })).toBe(5);
    expect(await code(flag, { status: "gone", severity: "error" })).toBe(6);
  });

  it("maps session wait-output outcomes", async () => {
    const flag = ["session", "wait-output", "7", "ready", "--exit-status"];
    expect(await code(flag, { matched: true, text: "ready" })).toBe(0);
    expect(await code(flag, { timedOut: true })).toBe(5);
    expect(await code(flag, { gone: true })).toBe(6);
  });

  it("maps the nested wait on session prompt --wait", async () => {
    const flag = ["session", "prompt", "7", "go", "--wait", "--exit-status"];
    expect(await code(flag, { delivered: true, wait: { status: "done" } })).toBe(0);
    expect(await code(flag, { delivered: true, wait: { status: "failed" } })).toBe(3);
    expect(await code(flag, { delivered: true, wait: { severity: "waiting" } })).toBe(4);
    expect(await code(flag, { delivered: true, wait: { timedOut: true } })).toBe(5);
    expect(await code(flag, { delivered: true, wait: { status: "gone" } })).toBe(6);
  });

  it("rejects --exit-status on prompt without --wait", async () => {
    expect(await code(["session", "prompt", "7", "go", "--exit-status"], { delivered: true })).toBe(
      2,
    );
  });
});

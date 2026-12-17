import { describe, it, expect } from "vitest";
import { formatError } from "../../src/cli/core.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";

describe("formatError", () => {
  it("enriches a 403 scope error with the connected token source and a fix", () => {
    const err = new MullionSocketError(403, "not permitted for this connection's scope");
    const msg = formatError(err, { tokenSource: "MULLION_AUTH_TOKEN_FILE" });
    expect(msg).toContain("MULLION_AUTH_TOKEN_FILE");
    expect(msg).toContain("set MULLION_AUTH_TOKEN");
  });

  it("tells a session its 403 is operator-only instead of to set MULLION_AUTH_TOKEN", () => {
    const err = new MullionSocketError(403, "not permitted for this connection's scope");
    const msg = formatError(err, { tokenSource: "MULLION_HOOK_TOKEN" });
    expect(msg).toContain("operator-only");
    expect(msg).toContain("coordinator");
    expect(msg).not.toContain("set MULLION_AUTH_TOKEN");
    expect(msg).toContain("export MULLION_AUTH_TOKEN=<token>");
    expect(msg).not.toContain(".env");
  });

  it("prints a session-scope target mismatch as-is, without the operator-only preamble", () => {
    const err = new MullionSocketError(
      403,
      "session-scoped connections may only target their own session's project",
    );
    const msg = formatError(err, { tokenSource: "MULLION_HOOK_TOKEN" });
    expect(msg).toBe(
      "session-scoped connections may only target their own session's project (connected via MULLION_HOOK_TOKEN).",
    );
    expect(msg).not.toContain("operator-only");
  });

  it("renders a non-scope MullionSocketError with its status", () => {
    const err = new MullionSocketError(404, "no such session");
    expect(formatError(err, {})).toBe("no such session (status 404)");
  });

  it("renders an unsupported-device-action MullionSocketError verbatim and falls back when message is empty", () => {
    const unsupported = new MullionSocketError(400, 'action "key" is not supported on ios devices');
    expect(formatError(unsupported, {})).toBe('action "key" is not supported on ios devices');
    expect(formatError(new MullionSocketError(500, ""), {})).toBe("request failed (status 500)");
  });

  it("falls back to a plain Error's message", () => {
    expect(formatError(new Error("boom"), {})).toBe("boom");
  });
});

// #2416 — the error body of a failed host request.
import { describe, it, expect } from "vitest";
import { refusalForStatus } from "../../src/services/agent-channel-tunnel.js";
import { HostRequestError } from "../../src/services/remote-host-errors.js";

describe("#2416 — host error body via refusalForStatus", () => {
  it("carries the agent's own body in HostRequestError", () => {
    const err = refusalForStatus("h1", 404, () => '{"error":"file not found"}');
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as HostRequestError).body).toBe('{"error":"file not found"}');
    expect((err as HostRequestError).message).toContain("404");
  });

  it("names the status in the message even when the body is empty", () => {
    const err = refusalForStatus("h1", 403, () => "");
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as HostRequestError).message).toContain("403");
  });
});

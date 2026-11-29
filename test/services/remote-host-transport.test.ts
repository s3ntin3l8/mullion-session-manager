import { describe, it, expect } from "vitest";
import { RemoteHostTransport } from "../../src/services/remote-host-transport.js";
import {
  HostAwaitingApprovalError,
  HostUnreachableError,
} from "../../src/services/remote-host-errors.js";

describe("RemoteHostTransport", () => {
  it("throws HostUnreachableError when channel is down or resolveTransport is omitted", async () => {
    const t = new RemoteHostTransport({ hostId: "h" });
    await expect(t.request("/internal/health", undefined, 1000)).rejects.toThrow(
      HostUnreachableError,
    );
  });

  it("throws HostUnreachableError with update message when operation is unsupported", async () => {
    const t = new RemoteHostTransport({
      hostId: "h",
      resolveTransport: () => ({
        kind: "unsupported",
        hostId: "h",
        operation: "channel-requests",
      }),
    });
    await expect(t.request("/internal/health", undefined, 1000)).rejects.toThrow(
      /update the agent/,
    );
  });

  it("throws HostAwaitingApprovalError when host is unapproved", async () => {
    const t = new RemoteHostTransport({
      hostId: "h",
      isApproved: () => false,
    });
    await expect(t.request("/internal/health", undefined, 1000)).rejects.toThrow(
      HostAwaitingApprovalError,
    );
  });
});

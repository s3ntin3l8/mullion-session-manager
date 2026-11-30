import { describe, it, expect, vi } from "vitest";
import { createConfigClient } from "../../src/services/remote-host-config.js";

// Issue #3427 — the request shapes the config facet's Docker calls put on the wire.
function config(request: ReturnType<typeof vi.fn>) {
  return createConfigClient({ request: request as never, capacityTimeoutMs: () => 2_000 });
}

describe("config facet: Docker and dev-server port", () => {
  it("asks for the services under a cwd, URL-encoded", async () => {
    const request = vi.fn().mockResolvedValue({ services: [], composeAvailable: false });
    await config(request).dockerServices("/a b/proj");
    expect(request).toHaveBeenCalledWith(
      "/internal/docker-services?cwd=%2Fa%20b%2Fproj",
      undefined,
      expect.any(Number),
    );
    // longer than the client's 5 s default: the agent's cold discovery can take ~15 s
    expect(request.mock.calls[0][2]).toBeGreaterThanOrEqual(20_000);
  });

  it("posts a compose action naming the service, never a docker argument, with a long timeout", async () => {
    const request = vi.fn().mockResolvedValue({ success: true });
    await config(request).dockerComposeAction(
      "/p",
      { composeProject: "s", service: "web" },
      "restart",
    );
    const [path, init, timeout] = request.mock.calls[0];
    expect(path).toBe("/internal/docker-compose-action");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      cwd: "/p",
      composeProject: "s",
      service: "web",
      action: "restart",
    });
    expect(timeout).toBeGreaterThan(60_000);
  });

  it("sends the session ids as a comma list", async () => {
    const request = vi.fn().mockResolvedValue({ port: "3000" });
    expect(await config(request).devServerPort(["1", "2"])).toEqual({ port: "3000" });
    expect(request).toHaveBeenCalledWith("/internal/dev-server-port?sessionIds=1%2C2");
  });
});

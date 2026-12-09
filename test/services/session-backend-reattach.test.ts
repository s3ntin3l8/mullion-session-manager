import type { FastifyInstance } from "fastify";
import type * as RemoteHostClientModule from "../../src/services/remote-host-client.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const clientMock = vi.hoisted(() => ({ reattach: vi.fn() }));
const gateMock = vi.hoisted(() => ({ gateLaunchOptions: vi.fn() }));

vi.mock("../../src/services/remote-host-client.js", async (importActual) => ({
  ...(await importActual<typeof RemoteHostClientModule>()),
  getRemoteHostClient: () => ({ sessions: clientMock }),
}));
vi.mock("../../src/services/host-agents.js", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  gateLaunchOptions: gateMock.gateLaunchOptions,
}));

import { resolveBackend } from "../../src/services/session-backend.js";
import { HostRequestError, HostUnreachableError } from "../../src/services/remote-host-client.js";

// #3175 — RemoteBackend.reattachSurviving: a reattach-only request that can
// never launch a program, and says which way it ended.

const backend = () => resolveBackend({} as FastifyInstance, "mac-1");
const opts = { id: "5", cwd: "/p", command: "claude", cols: 80, rows: 24 };

describe("RemoteBackend.reattachSurviving", () => {
  beforeEach(() => {
    clientMock.reattach.mockReset();
    gateMock.gateLaunchOptions.mockReset().mockResolvedValue({ ok: true });
  });

  it("reattaches", async () => {
    clientMock.reattach.mockResolvedValue(undefined);
    await expect(backend().reattachSurviving!(opts)).resolves.toBe("reattached");
    expect(gateMock.gateLaunchOptions).toHaveBeenCalledWith(expect.anything(), "mac-1", [
      "reattachOnly",
    ]);
  });

  it("maps the agent's 409 to not-running and any other refusal to refused", async () => {
    clientMock.reattach.mockRejectedValueOnce(new HostRequestError("mac-1", 409, "gone"));
    await expect(backend().reattachSurviving!(opts)).resolves.toBe("not-running");
    clientMock.reattach.mockRejectedValueOnce(new HostRequestError("mac-1", 400, "bad"));
    await expect(backend().reattachSurviving!(opts)).resolves.toBe("refused");
  });

  it("does not send the request to an agent that would strip reattachOnly and launch", async () => {
    gateMock.gateLaunchOptions.mockResolvedValue({
      ok: false,
      code: "unsupported",
      message: "update the agent",
    });
    await expect(backend().reattachSurviving!(opts)).resolves.toBe("refused");
    expect(clientMock.reattach).not.toHaveBeenCalled();
  });

  it("throws when the host cannot be asked, never reading it as dead", async () => {
    gateMock.gateLaunchOptions.mockResolvedValue({
      ok: false,
      code: "unreachable",
      message: "host down",
    });
    await expect(backend().reattachSurviving!(opts)).rejects.toThrow("host down");
    gateMock.gateLaunchOptions.mockResolvedValue({ ok: true });
    clientMock.reattach.mockRejectedValue(new HostUnreachableError("mac-1", "down"));
    await expect(backend().reattachSurviving!(opts)).rejects.toThrow();
  });
});

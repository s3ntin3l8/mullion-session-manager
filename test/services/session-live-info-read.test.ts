import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const liveStatus = vi.fn();
vi.mock("../../src/services/session-backend.js", () => ({
  resolveBackend: () => ({ liveStatus }),
}));

const { readSessionLiveInfo } = await import("../../src/services/session-live-info.js");
const { HostRequestError, HostUnreachableError } =
  await import("../../src/services/remote-host-client.js");

// Issue #1962 — the one read both `GET /api/sessions/:id` and the control
// socket's remote wait build a session's status from.

const warn = vi.fn();
const app = { log: { warn } } as unknown as FastifyInstance;
const row = { id: 7 } as never;

describe("readSessionLiveInfo", () => {
  afterEach(() => {
    liveStatus.mockReset();
    warn.mockReset();
  });

  it("returns the host's info for the session", async () => {
    const info = { alive: true };
    liveStatus.mockResolvedValue({ "7": info });
    await expect(readSessionLiveInfo(app, row, 30_000, "mac")).resolves.toEqual({
      info,
      hostReachable: true,
    });
    // A plain read asks exactly as `withLiveStatus` always did.
    expect(liveStatus).toHaveBeenCalledWith(["7"], 30_000);
  });

  it("asks the host for a fresh read, bypassing its cache, when told to", async () => {
    liveStatus.mockResolvedValue({ "7": null });
    await readSessionLiveInfo(app, row, 30_000, "mac", { fresh: true });
    expect(liveStatus).toHaveBeenCalledWith(["7"], 30_000, undefined, { fresh: true });
  });

  it("reports a session the host does not know as null info on a reachable host", async () => {
    liveStatus.mockResolvedValue({});
    await expect(readSessionLiveInfo(app, row, 30_000, "mac")).resolves.toEqual({
      info: null,
      hostReachable: true,
    });
  });

  it("calls a host that cannot be reached unreachable, and hands back why", async () => {
    const err = new HostUnreachableError("mac", new Error("ECONNREFUSED"));
    liveStatus.mockRejectedValue(err);

    const result = await readSessionLiveInfo(app, row, 30_000, "mac");

    expect(result).toEqual({
      info: null,
      hostReachable: false,
      failure: "unreachable",
      error: err,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "mac", sessionId: 7 }),
      "host unreachable, reporting default live status",
    );
  });

  it("does not blame the network for a host that ANSWERED with an error", async () => {
    const err = new HostRequestError("mac", 429, "Too Many Requests");
    liveStatus.mockRejectedValue(err);

    const result = await readSessionLiveInfo(app, row, 30_000, "mac");

    expect(result).toEqual({
      info: null,
      hostReachable: false,
      failure: "refused",
      error: err,
      // The status travels with the result so the REST path can say it.
      hostRefusedStatus: 429,
    });
    // The same default view as an unreachable host (the REST path is unchanged),
    // but a log line that says what actually happened.
    const [, message] = warn.mock.calls[0] as [unknown, string];
    expect(message).toMatch(/answered .* with an error/);
    expect(message).not.toMatch(/unreachable/);
  });

  it("hands the refusing status to the session view, so it does not say 'unreachable'", async () => {
    liveStatus.mockRejectedValue(new HostRequestError("mac", 403, "revoked"));
    const { withLiveStatus } = await import("../../src/services/session-live-info.js");
    const view = await withLiveStatus(
      { ...app, config: {}, browser: undefined } as unknown as FastifyInstance,
      {
        id: 7,
        projectId: 1,
        status: "active",
        command: "claude",
        env: null,
        nameLocked: true,
      } as never,
      30_000,
      "mac",
    );
    expect(view.sessionStatus).toBe("suspended");
    expect(view.sessionStatusDetail).toBe("host rejected the request (HTTP 403)");
  });

  it("treats a busy host as unreachable (nothing observed) and sets failure: 'busy'", async () => {
    const { HostBusyError } = await import("../../src/services/remote-host-errors.js");
    const err = new HostBusyError("mac", new Error("slot cap"));
    liveStatus.mockRejectedValue(err);

    const result = await readSessionLiveInfo(app, row, 30_000, "mac");

    expect(result).toEqual({
      info: null,
      hostReachable: false,
      failure: "busy",
      error: err,
      hostBusy: true,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "mac", sessionId: 7 }),
      "host busy, reporting default live status",
    );
  });

  it("hands the busy condition to the session view, reporting suspended with busy detail", async () => {
    const { HostBusyError } = await import("../../src/services/remote-host-errors.js");
    liveStatus.mockRejectedValue(new HostBusyError("mac", new Error("slot cap")));
    const { withLiveStatus } = await import("../../src/services/session-live-info.js");
    const view = await withLiveStatus(
      { ...app, config: {}, browser: undefined } as unknown as FastifyInstance,
      {
        id: 7,
        projectId: 1,
        status: "active",
        command: "claude",
        env: null,
        nameLocked: true,
      } as never,
      30_000,
      "mac",
    );
    expect(view.sessionStatus).toBe("suspended");
    expect(view.sessionStatusDetail).toBe("host busy — may still be running");
  });
});

describe("withLiveInfo canQueuePrompts", () => {
  it("matches getAdapterPromptFraming for claude, mcode (with hooks), and bash", async () => {
    const { withLiveInfo } = await import("../../src/services/session-live-info.js");
    const { getAdapterPromptFraming } = await import("../../src/services/hook-adapters/index.js");
    const fakeApp = { ...app, config: {}, browser: undefined } as unknown as FastifyInstance;
    const cases: Array<{ command: string; hookEmits: string[]; expected: boolean }> = [
      { command: "claude", hookEmits: ["stop"], expected: true },
      { command: "mcode", hookEmits: ["stop"], expected: false },
      { command: "bash", hookEmits: [], expected: false },
    ];

    for (const { command, hookEmits, expected } of cases) {
      const view = withLiveInfo(
        fakeApp,
        { id: 7, projectId: 1, status: "active", command, env: null } as never,
        { alive: true, hookEmits } as never,
        "local",
      );
      expect(view.canQueuePrompts, command).toBe(expected);
      expect(view.canQueuePrompts, command).toBe(
        getAdapterPromptFraming(command, "x", { bracketedPaste: false }) !== null,
      );
    }
  });
});

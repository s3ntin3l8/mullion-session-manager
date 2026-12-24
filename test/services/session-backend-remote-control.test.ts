import type { FastifyInstance } from "fastify";
import type * as RemoteHostClientModule from "../../src/services/remote-host-client.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const clientMock = vi.hoisted(() => ({
  prompt: vi.fn(),
  interrupt: vi.fn(),
  transcript: vi.fn(),
  subagentTranscript: vi.fn(),
  usage: vi.fn(),
  waitOutput: vi.fn(),
  liveStatus: vi.fn(),
  compareWorktreePaths: vi.fn(),
}));

vi.mock("../../src/services/remote-host-client.js", async (importActual) => ({
  ...(await importActual<typeof RemoteHostClientModule>()),
  getRemoteHostClient: () => ({ sessions: clientMock }),
}));

import { resolveBackend } from "../../src/services/session-backend.js";
import { REMOTE_WAIT_CHUNK_MS } from "../../src/services/session-prompt.js";
import { HostRequestError, HostUnreachableError } from "../../src/services/remote-host-client.js";
import { HostOutcomeUnknownError } from "../../src/services/remote-host-errors.js";

// Issue #1951 — `sessions.prompt` / `sessions.wait_for_output` against a child
// whose PTY lives on another host. A refusal is a VALUE, never a throw.

const backend = () => resolveBackend({} as FastifyInstance, "mac-1");
const waitReq = (over: Record<string, unknown> = {}) => ({
  match: "BUILD OK",
  regex: false,
  timeoutMs: 120_000,
  signal: new AbortController().signal,
  alive: () => true,
  ...over,
});

describe("RemoteBackend.prompt", () => {
  beforeEach(() => {
    clientMock.prompt.mockReset();
    clientMock.waitOutput.mockReset();
  });

  it("returns the output offset the agent reports", async () => {
    clientMock.prompt.mockResolvedValue({ outputOffset: 17 });
    await expect(backend().prompt("5", { text: "go", submit: true })).resolves.toEqual({
      ok: true,
      outputOffset: 17,
    });
    expect(clientMock.prompt).toHaveBeenCalledWith("5", { text: "go", submit: true });
  });

  it("hands the agent's event head to the caller as afterSeq (#1962)", async () => {
    clientMock.prompt.mockResolvedValue({ outputOffset: 17, afterSeq: 42 });
    await expect(backend().prompt("5", { text: "go", submit: true })).resolves.toEqual({
      ok: true,
      outputOffset: 17,
      afterSeq: 42,
    });
  });

  it("passes the `fresh` live-status option through to the client (#1962)", async () => {
    clientMock.liveStatus.mockResolvedValue({ "5": null });
    await backend().liveStatus(["5"], 1000, undefined, { fresh: true });
    expect(clientMock.liveStatus).toHaveBeenCalledWith(["5"], 1000, undefined, {
      fresh: true,
    });
  });

  it("passes through the status and message of an agent's 422 refusal", async () => {
    clientMock.prompt.mockRejectedValue(
      new HostRequestError("mac-1", 422, JSON.stringify({ status: 501, error: "no framing" })),
    );
    await expect(backend().prompt("5", { text: "go", submit: true })).resolves.toEqual({
      ok: false,
      status: 501,
      error: "no framing",
    });
  });

  it("reports an agent too old to have the route as 501 'upgrade it'", async () => {
    clientMock.prompt.mockRejectedValue(new HostRequestError("mac-1", 404, "Not Found"));
    const out = await backend().prompt("5", { text: "go", submit: true });
    expect(out).toMatchObject({ ok: false, status: 501 });
    expect(out.ok === false && out.error).toMatch(/does not support session-control.*Update/);
  });

  it("reports an unparseable 422 and any other rejection as 502", async () => {
    clientMock.prompt.mockRejectedValueOnce(new HostRequestError("mac-1", 422, "not json"));
    await expect(backend().prompt("5", { text: "go", submit: true })).resolves.toMatchObject({
      ok: false,
      status: 502,
    });
    clientMock.prompt.mockRejectedValueOnce(new HostRequestError("mac-1", 403, ""));
    await expect(backend().prompt("5", { text: "go", submit: true })).resolves.toMatchObject({
      ok: false,
      status: 502,
    });
  });

  it("reports an unreachable host as 502 rather than throwing", async () => {
    clientMock.prompt.mockRejectedValue(
      new HostUnreachableError("mac-1", new Error("ECONNREFUSED")),
    );
    await expect(backend().prompt("5", { text: "go", submit: true })).resolves.toMatchObject({
      ok: false,
      status: 502,
      error: expect.stringMatching(/unreachable/),
    });
  });

  it("reports a channel lost mid-prompt as possibly delivered, never as unreachable (#2637)", async () => {
    clientMock.prompt.mockRejectedValue(
      new HostOutcomeUnknownError("mac-1", new Error("channel closed")),
    );
    const out = await backend().prompt("5", { text: "go", submit: true });
    expect(out).toMatchObject({
      ok: false,
      status: 502,
      error: expect.stringMatching(/MAY HAVE BEEN DELIVERED/),
    });
    expect((out as { error: string }).error).not.toMatch(/unreachable/);
  });
});

describe("RemoteBackend.waitOutput", () => {
  beforeEach(() => {
    clientMock.prompt.mockReset();
    clientMock.waitOutput.mockReset();
  });

  it("reports a lost channel as plain unreachable: a read has nothing to double-deliver", async () => {
    clientMock.waitOutput.mockRejectedValue(
      new HostOutcomeUnknownError("mac-1", new Error("channel closed")),
    );
    const out = await backend().waitOutput("5", waitReq());
    expect(out).toMatchObject({
      failed: true,
      status: 502,
      error: expect.stringMatching(/unreachable/),
    });
    expect((out as { error: string }).error).not.toMatch(/DELIVERED/);
  });

  it("reports a lost channel on the transcript read as plain unreachable", async () => {
    clientMock.transcript.mockRejectedValue(
      new HostOutcomeUnknownError("mac-1", new Error("channel closed")),
    );
    const out = await backend().getTranscript("5", {} as never);
    expect(out).toMatchObject({
      ok: false,
      status: 502,
      error: expect.stringMatching(/unreachable/),
    });
  });

  it("returns a match from the first chunk", async () => {
    clientMock.waitOutput.mockResolvedValue({
      matched: true,
      text: "BUILD OK",
      line: "BUILD OK",
      outputOffset: 99,
    });
    await expect(backend().waitOutput("5", waitReq({ afterOffset: 4 }))).resolves.toEqual({
      matched: true,
      text: "BUILD OK",
      line: "BUILD OK",
      outputOffset: 99,
    });
    expect(clientMock.waitOutput).toHaveBeenCalledWith("5", {
      match: "BUILD OK",
      regex: false,
      timeoutMs: REMOTE_WAIT_CHUNK_MS,
      afterOffset: 4,
    });
  });

  it("sends afterSeq with every chunk so the host resolves the window (#3159)", async () => {
    clientMock.waitOutput
      .mockResolvedValueOnce({ matched: false, timedOut: true, outputOffset: 100 })
      .mockResolvedValueOnce({ matched: true, text: "x", line: "x", outputOffset: 120 });
    await backend().waitOutput("5", waitReq({ afterOffset: 4, afterSeq: 9 }));
    const calls = clientMock.waitOutput.mock.calls.map((c) => c[1]);
    expect(calls[0]).toMatchObject({ afterOffset: 4, afterSeq: 9 });
    expect(calls[1]).toMatchObject({ afterOffset: 100, afterSeq: 9 });
  });

  it("loops in bounded chunks, resuming each from the previous chunk's offset", async () => {
    clientMock.waitOutput
      .mockResolvedValueOnce({ matched: false, timedOut: true, outputOffset: 100 })
      .mockResolvedValueOnce({ matched: false, timedOut: true, outputOffset: 250 })
      .mockResolvedValueOnce({ matched: true, text: "x", line: "x", outputOffset: 300 });
    const out = await backend().waitOutput("5", waitReq());
    expect(out).toMatchObject({ matched: true, outputOffset: 300 });
    const calls = clientMock.waitOutput.mock.calls.map((c) => c[1]);
    // The first chunk had no cursor ("only output from now on"); later ones
    // resume exactly where the last stopped, so nothing is lost between two
    // requests.
    expect(calls[0]).not.toHaveProperty("afterOffset");
    expect(calls[1]).toMatchObject({ afterOffset: 100 });
    expect(calls[2]).toMatchObject({ afterOffset: 250 });
    expect(calls.every((c) => c.timeoutMs <= REMOTE_WAIT_CHUNK_MS)).toBe(true);
  });

  it("times out once the overall deadline has passed, with the cursor to resume from", async () => {
    vi.useFakeTimers();
    try {
      clientMock.waitOutput.mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(REMOTE_WAIT_CHUNK_MS);
        return { matched: false, timedOut: true, outputOffset: 7 };
      });
      const out = await backend().waitOutput("5", waitReq({ timeoutMs: 90_000 }));
      expect(out).toEqual({ matched: false, timedOut: true, outputOffset: 7 });
      // 90s = one 60s chunk, then a 30s remainder — not a third request.
      expect(clientMock.waitOutput).toHaveBeenCalledTimes(2);
      expect(clientMock.waitOutput.mock.calls[1][1].timeoutMs).toBe(30_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops without asking the host again once the caller aborts", async () => {
    const controller = new AbortController();
    clientMock.waitOutput.mockImplementation(async () => {
      controller.abort();
      return { matched: false, timedOut: true, outputOffset: 1 };
    });
    await expect(
      backend().waitOutput("5", waitReq({ signal: controller.signal })),
    ).resolves.toEqual({ aborted: true });
    expect(clientMock.waitOutput).toHaveBeenCalledTimes(1);
  });

  it("reports gone, without another request, once the caller is no longer active", async () => {
    let active = true;
    clientMock.waitOutput.mockImplementation(async () => {
      active = false;
      return { matched: false, timedOut: true, outputOffset: 5 };
    });
    await expect(
      backend().waitOutput("5", waitReq({ alive: () => active })),
    ).resolves.toMatchObject({ matched: false, gone: true });
    expect(clientMock.waitOutput).toHaveBeenCalledTimes(1);
  });

  it("passes through a gone result and a not-running one", async () => {
    clientMock.waitOutput.mockResolvedValueOnce({
      matched: false,
      gone: true,
      outputOffset: 3,
    });
    await expect(backend().waitOutput("5", waitReq())).resolves.toMatchObject({ gone: true });
    clientMock.waitOutput.mockResolvedValueOnce({ notRunning: true });
    await expect(backend().waitOutput("5", waitReq())).resolves.toEqual({ notRunning: true });
  });

  it("reports an old agent and an unreachable host as failures, not throws", async () => {
    clientMock.waitOutput.mockRejectedValueOnce(new HostRequestError("mac-1", 404, "Not Found"));
    await expect(backend().waitOutput("5", waitReq())).resolves.toMatchObject({
      failed: true,
      status: 501,
    });
    clientMock.waitOutput.mockRejectedValueOnce(
      new HostUnreachableError("mac-1", new Error("down")),
    );
    await expect(backend().waitOutput("5", waitReq())).resolves.toMatchObject({
      failed: true,
      status: 502,
    });
  });
});

describe("RemoteBackend.compareWorktreePaths", () => {
  it("does not send further batches after a sweep cancels a slow comparison", async () => {
    let finish!: (value: unknown) => void;
    clientMock.compareWorktreePaths.mockReset().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const entries = Array.from({ length: 257 }, (_, i) => ({ id: String(i), cwd: "/repo" }));
    const controller = new AbortController();
    const result = backend().compareWorktreePaths("/repo/worktree", entries, controller.signal);
    controller.abort();
    finish({ generation: "a", stable: true, relations: Array(256).fill("outside") });
    expect(await result).toEqual(Array(257).fill("unknown"));
    expect(clientMock.compareWorktreePaths).toHaveBeenCalledTimes(1);
  });
  it("rejects stale comparisons when live state changes between batches", async () => {
    clientMock.compareWorktreePaths
      .mockReset()
      .mockResolvedValueOnce({
        generation: "a",
        stable: true,
        relations: Array(256).fill("outside"),
      })
      .mockResolvedValueOnce({ generation: "b", stable: true, relations: ["outside"] });
    const entries = Array.from({ length: 257 }, (_, i) => ({ id: String(i), cwd: "/repo" }));
    expect(await backend().compareWorktreePaths("/repo/worktree", entries)).toEqual(
      Array(257).fill("unknown"),
    );
  });
  it("treats missing, unstable, old and unreachable replies as unknown", async () => {
    const entries = [{ id: "1", cwd: "/repo" }];
    for (const reply of [
      { stable: false, generation: "a", relations: ["outside"] },
      { stable: true, generation: "a", relations: [] },
      null,
    ]) {
      clientMock.compareWorktreePaths.mockReset().mockResolvedValue(reply);
      expect(await backend().compareWorktreePaths("/repo/worktree", entries)).toEqual(["unknown"]);
    }
    clientMock.compareWorktreePaths.mockReset().mockRejectedValue(new Error("old agent"));
    expect(await backend().compareWorktreePaths("/repo/worktree", entries)).toEqual(["unknown"]);
  });
});

// Issue #2268 — `sessions.transcript` against a session on another host.
describe("RemoteBackend.getTranscript", () => {
  const query = { afterSeq: 0, limit: 10, fullTools: false };
  beforeEach(() => clientMock.transcript.mockReset());

  it("returns the agent's page unchanged, and a refusal as a value", async () => {
    const page = { ok: true, entries: [], nextSeq: 999, more: false };
    clientMock.transcript.mockResolvedValueOnce(page);
    expect(await backend().getTranscript("5", query)).toEqual(page);
    expect(clientMock.transcript).toHaveBeenCalledWith("5", query);

    const refusal = { ok: false, status: 501, error: "not-supported" };
    clientMock.transcript.mockResolvedValueOnce(refusal);
    expect(await backend().getTranscript("5", query)).toEqual(refusal);
  });

  it("reports an agent that predates the route as not supported", async () => {
    clientMock.transcript.mockRejectedValueOnce(new HostRequestError("mac-1", 404, ""));
    expect(await backend().getTranscript("5", query)).toMatchObject({ ok: false, status: 501 });
  });

  it("tells a rejection apart from an unreachable host", async () => {
    clientMock.transcript.mockRejectedValueOnce(new HostRequestError("mac-1", 429, "slow"));
    expect(await backend().getTranscript("5", query)).toMatchObject({
      ok: false,
      status: 502,
      error: expect.stringContaining("HTTP 429"),
    });
    clientMock.transcript.mockRejectedValueOnce(
      new HostUnreachableError("mac-1", new Error("down")),
    );
    expect(await backend().getTranscript("5", query)).toMatchObject({
      ok: false,
      status: 502,
      error: expect.stringContaining("unreachable"),
    });
  });
});

// Issue #3996 — a subagent's transcript against a session on another host.
describe("RemoteBackend.getSubagentTranscript", () => {
  const query = { afterSeq: 0, limit: 10, fullTools: false };
  beforeEach(() => clientMock.subagentTranscript.mockReset());

  it("returns the agent's page, and a refusal as a value", async () => {
    const page = { ok: true, entries: [], nextSeq: 999, more: false };
    clientMock.subagentTranscript.mockResolvedValueOnce(page);
    expect(await backend().getSubagentTranscript("5", "a1", query)).toEqual(page);
    expect(clientMock.subagentTranscript).toHaveBeenCalledWith("5", "a1", query);
  });

  it("reports an agent that predates the route as not supported", async () => {
    clientMock.subagentTranscript.mockRejectedValueOnce(new HostRequestError("mac-1", 404, ""));
    expect(await backend().getSubagentTranscript("5", "a1", query)).toMatchObject({
      ok: false,
      status: 501,
    });
  });

  it("reports an unreachable host", async () => {
    clientMock.subagentTranscript.mockRejectedValueOnce(
      new HostUnreachableError("mac-1", new Error("down")),
    );
    expect(await backend().getSubagentTranscript("5", "a1", query)).toMatchObject({
      ok: false,
      status: 502,
    });
  });
});

describe("RemoteBackend.interrupt", () => {
  beforeEach(() => {
    clientMock.interrupt.mockReset();
  });

  it("reports success when the agent interrupts", async () => {
    clientMock.interrupt.mockResolvedValue({ interrupted: true });
    await expect(backend().interrupt("5")).resolves.toEqual({ ok: true });
    expect(clientMock.interrupt).toHaveBeenCalledWith("5");
  });

  it("passes through the status and message of an agent's 422 refusal", async () => {
    clientMock.interrupt.mockRejectedValue(
      new HostRequestError("mac-1", 422, JSON.stringify({ status: 501, error: "no sequence" })),
    );
    await expect(backend().interrupt("5")).resolves.toEqual({
      ok: false,
      status: 501,
      error: "no sequence",
    });
  });

  it("reports a lost channel as possibly delivered, so the caller does not blindly resend Esc", async () => {
    clientMock.interrupt.mockRejectedValue(
      new HostOutcomeUnknownError("mac-1", new Error("channel closed")),
    );
    const out = await backend().interrupt("5");
    expect(out).toMatchObject({ ok: false, status: 502 });
    expect(out.ok === false && out.error).toMatch(/MAY HAVE BEEN DELIVERED/);
  });

  it("reports an agent too old to have the route as a 501 'unsupported'", async () => {
    clientMock.interrupt.mockRejectedValue(new HostRequestError("mac-1", 404, "Not Found"));
    const out = await backend().interrupt("5");
    expect(out).toMatchObject({ ok: false, status: 501 });
    expect(out.ok === false && out.error).toMatch(/does not support session-interrupt.*Update/);
  });
});

// Issue #4176 — token usage of a session on another host.
describe("RemoteBackend.getUsage", () => {
  beforeEach(() => clientMock.usage.mockReset());

  it("hands the stored state to the agent and returns its answer", async () => {
    const answer = { ok: false, error: "the session is not running" };
    clientMock.usage.mockResolvedValueOnce(answer);
    expect(await backend().getUsage("5", null)).toEqual(answer);
    expect(clientMock.usage).toHaveBeenCalledWith("5", null);
  });
});

import { describe, expect, it, vi } from "vitest";
import { createSessionsClient } from "../../src/services/remote-host-sessions.js";
import { attachStreamQuery } from "../../src/services/agent-channel-streams.js";
import { acceptAttachStream } from "../../src/services/internal-streams.js";

// #4628 — a reattach carries a restricted session's credential mode in the
// `githubAuth` field agents already accept, with no token.
describe("remote reattach of a restricted session", () => {
  const opts = { id: "1", cwd: "/w", command: "bash", cols: 80, rows: 24 };

  async function body(extra: { githubAuthMode?: "task" }) {
    const request = vi.fn(async (_path: string, _init: { body: string }) => undefined);
    const client = createSessionsClient({ request: request as never });
    await client.reattach({ ...opts, ...extra });
    return JSON.parse(request.mock.calls[0]![1].body) as Record<string, unknown>;
  }

  it("sends the task mode, and nothing for an ordinary session", async () => {
    expect(await body({ githubAuthMode: "task" })).toEqual({
      ...opts,
      githubAuth: { mode: "task" },
      reattachOnly: true,
    });
    expect(await body({})).toEqual({ ...opts, reattachOnly: true });
  });
});

describe("remote terminal attach of a restricted session", () => {
  it("carries the task mode through the attach query to the agent's PtyManager", async () => {
    const getOrCreate = vi.fn((_opts: unknown) => ({
      spawnOutcome: () => Promise.resolve(),
      isAlive: false,
    }));
    const app = {
      pty: {
        get: () => undefined,
        getOrCreate,
        isMasterAliveState: async () => "alive",
        sessionsDir: "/nonexistent",
      },
    };
    const socket = { readyState: 1, OPEN: 1, on: vi.fn(), close: vi.fn(), send: vi.fn() };
    const base = { id: "1", cwd: "/w", command: "bash", cols: 80, rows: 24 };

    for (const githubAuthMode of ["task", undefined] as const) {
      const query = attachStreamQuery({ ...base, githubAuthMode });
      getOrCreate.mockClear();
      acceptAttachStream(app as never, socket as never, query);
      await vi.waitFor(() => expect(getOrCreate).toHaveBeenCalled());
      expect((getOrCreate.mock.lastCall![0] as { githubAuthMode?: string }).githubAuthMode).toBe(
        githubAuthMode,
      );
    }
  });
});

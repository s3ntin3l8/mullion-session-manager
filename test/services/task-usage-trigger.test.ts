// Issue #4176 — which events refresh a task session's usage.
import { describe, it, expect, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { refreshUsageForEvent } from "../../src/services/task-usage.js";
import type { NotificationEvent } from "../../src/services/pty-manager.js";

const event = (kind: string, payload: object) =>
  ({ sessionId: "1", kind, payload }) as unknown as NotificationEvent;

describe("refreshUsageForEvent", () => {
  const read = (e: NotificationEvent) => {
    const select = vi.fn(() => {
      throw new Error("no db");
    });
    const app = { db: { select }, log: { debug: vi.fn() } } as unknown as FastifyInstance;
    refreshUsageForEvent(app, e);
    return new Promise<boolean>((resolve) =>
      setImmediate(() => resolve(select.mock.calls.length > 0)),
    );
  };

  it("reads on a turn end and on an exit", async () => {
    expect(await read(event("status_change", { turnCompleted: true }))).toBe(true);
    expect(await read(event("status_change", { reason: "exited" }))).toBe(true);
    expect(await read(event("session_end", {}))).toBe(true);
  });

  it("ignores everything else", async () => {
    expect(await read(event("status_change", { phase: "thinking" }))).toBe(false);
    expect(await read(event("title_change", {}))).toBe(false);
  });

  it("ignores a status change with no payload, as a remote frame can be", async () => {
    const bare = (payload?: null) =>
      ({
        sessionId: 1,
        seq: 1,
        kind: "status_change",
        ts: 1,
        payload,
      }) as unknown as NotificationEvent;
    expect(await read(bare())).toBe(false);
    expect(await read(bare(null))).toBe(false);
  });
});

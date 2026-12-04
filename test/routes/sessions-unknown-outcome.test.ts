// #2637 follow-up — a review-gate decision or an attention ack whose connection
// to the session's host was lost after the request was sent has an UNKNOWN
// outcome: the route says so (502) instead of "failed to reach host", which
// invites a blind retry. Its own file: the pre-split sessions suite was at its size ceiling.
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

const { mockClient } = vi.hoisted(() => ({
  mockClient: {
    reviewGate: vi.fn(),
    acknowledgeAttention: vi.fn(),
  },
}));
vi.mock("../../src/services/remote-host-client.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRemoteHostClient: () => ({ sessions: mockClient }),
}));

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      setImmediate(() => {
        ee.emit("exit", 0);
        ee.stdout = new EventEmitter();
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

const { HostOutcomeUnknownError, HostUnreachableError } =
  await import("../../src/services/remote-host-errors.js");
const { sessions } = await import("../../src/db/schema.js");

describe("remote session control calls with an unknown outcome", () => {
  async function setup() {
    const app = await buildTestApp();
    const created = await POST(app, "/api/projects", {
      allowDuplicate: true,
      createDir: true,
      name: "p-unknown",
      cwd: "/tmp",
    });
    const projectId = created.json().id as number;
    const [row] = app.db
      .insert(sessions)
      .values({ projectId, command: "claude", cwd: "/tmp", status: "active", hostId: "h1" })
      .returning()
      .all();
    return { app, sessionId: row.id };
  }

  it.each(["review-gate", "attention/ack"])(
    "%s: an unknown outcome is a 502 that says it may have been delivered",
    async (suffix) => {
      const { app, sessionId } = await setup();
      mockClient.reviewGate.mockRejectedValue(
        new HostOutcomeUnknownError("h1", new Error("closed")),
      );
      mockClient.acknowledgeAttention.mockRejectedValue(
        new HostOutcomeUnknownError("h1", new Error("closed")),
      );
      const res = await POST(
        app,
        `/api/sessions/${sessionId}/${suffix}`,
        suffix === "review-gate" ? { decision: "approved" } : undefined,
      );
      expect(res.statusCode).toBe(502);
      expect(res.json().message).toContain("MAY HAVE BEEN DELIVERED");
    },
  );

  it("a plain unreachable error keeps the generic bad-gateway answer", async () => {
    const { app, sessionId } = await setup();
    mockClient.acknowledgeAttention.mockRejectedValue(
      new HostUnreachableError("h1", new Error("down")),
    );
    const res = await POST(app, `/api/sessions/${sessionId}/attention/ack`);
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe("Failed to deliver acknowledgement to host");
  });
});

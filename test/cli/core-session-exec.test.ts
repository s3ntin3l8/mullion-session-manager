import { describe, it, expect, vi } from "vitest";
import { runSessionExec } from "../../src/cli/core.mjs";
import { fakeIo, FakeStream } from "../helpers/cli-core-fakes.js";

// ---------------------------------------------------------------------------
// runSessionExec — fake client + fake io, per the plan's own
// "keep raw I/O in mullion.mjs, pure mapping here" split.
// ---------------------------------------------------------------------------

describe("runSessionExec", () => {
  it("creates a session, attaches, forwards stdin as input, and writes decoded data frames to stdout", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async (op: string) => {
        if (op === "sessions.create") return { id: 42 };
        return {};
      }),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: false },
      io,
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.request).toHaveBeenCalledWith(
      "sessions.create",
      {
        projectId: 1,
        command: "bash",
      },
      { timeoutMs: expect.any(Number) },
    );
    expect(client.openStream).toHaveBeenCalledWith("sessions.attach", {
      sessionId: 42,
      cols: 80,
      rows: 24,
    });
    expect(io.setRawMode).toHaveBeenCalledWith(true);

    io.stdin.emit("data", Buffer.from("ls\n"));
    expect(stream.sent).toContainEqual({
      op: "sessions.input",
      body: { b64: Buffer.from("ls\n").toString("base64") },
    });

    stream.emit("frame", { type: "data", b64: Buffer.from("output").toString("base64") });
    expect(io.written.map((b) => b.toString())).toContain("output");

    io.resizeHandlers[0]();
    expect(stream.sent).toContainEqual({ op: "sessions.resize", body: { cols: 80, rows: 24 } });

    stream.emit("frame", { type: "exited" });
    stream.emit("close");
    const result = await execPromise;
    expect(result).toEqual({ sessionId: 42, exited: true });
    expect(io.setRawMode).toHaveBeenCalledWith(false);
  });

  it("detaches (not kills) on local interrupt by default", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async () => ({ id: 1 })),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: false },
      io,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    io.interruptHandlers[0]();
    await execPromise;
    expect(stream.closed).toBe(true);
    expect(client.request).not.toHaveBeenCalledWith("sessions.kill", expect.anything());
  });

  it("kills on local interrupt when killOnExit is set", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async () => ({ id: 7 })),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: true },
      io,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    io.interruptHandlers[0]();
    await execPromise;
    expect(client.request).toHaveBeenCalledWith("sessions.kill", { sessionId: 7 });
  });

  it("does not kill a session that already exited on its own, even with killOnExit set", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async (op: string) => (op === "sessions.create" ? { id: 9 } : {})),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: true },
      io,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.emit("frame", { type: "exited" });
    stream.emit("close");
    await execPromise;
    expect(client.request).not.toHaveBeenCalledWith("sessions.kill", expect.anything());
  });

  it("propagates a failed sessions.attach (rejected stream.opened) as a thrown error instead of hanging or crashing", async () => {
    const stream = new FakeStream(Promise.reject(new Error("no such session")));
    const client = {
      request: vi.fn(async () => ({ id: 1 })),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    await expect(
      runSessionExec(
        client,
        { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: false },
        io,
      ),
    ).rejects.toThrow("no such session");
    // Never reached raw-mode setup — nothing to clean up, and definitely
    // nothing left enabled.
    expect(io.setRawMode).not.toHaveBeenCalled();
  });

  it("restores raw mode via finally, and warns on stderr rather than silently swallowing, when the kill-on-exit request fails", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async (op: string) => {
        if (op === "sessions.create") return { id: 3 };
        if (op === "sessions.kill") throw new Error("kill failed");
        return {};
      }),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: true },
      io,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    io.interruptHandlers[0]();
    // sessions.kill's own rejection is caught (never rejects execPromise
    // itself) — but is now surfaced as a warning, not silently swallowed
    // (Hermes review, PR #402).
    await execPromise;
    expect(io.setRawMode).toHaveBeenCalledWith(false);
    expect(io.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining("failed to kill session 3: kill failed"),
    );
  });
});

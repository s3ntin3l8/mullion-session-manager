import { describe, it, expect, vi } from "vitest";
import { runEventsTail, runCommand } from "../../src/cli/core.mjs";
import { fakeIo, FakeStream, fakeClient } from "../helpers/cli-core-fakes.js";

describe("events tail command mapping", () => {
  it("--children on `events tail` reaches the subscribe body", async () => {
    const stream = new FakeStream();
    const client = { ...fakeClient(), openStream: vi.fn(async () => stream) };
    const io = fakeIo();
    const run = runCommand(["events", "tail", "--children"], { client, io });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.openStream).toHaveBeenCalledWith("events.subscribe", { includeChildren: true });
    io.interruptHandlers[0]();
    await run;
  });
});

describe("runEventsTail", () => {
  it("--children opts the subscription into the caller's children", async () => {
    const stream = new FakeStream();
    const client = { openStream: vi.fn(async () => stream) };
    const io = fakeIo();
    const tailPromise = runEventsTail(client, io, { includeChildren: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.openStream).toHaveBeenCalledWith("events.subscribe", { includeChildren: true });
    io.interruptHandlers[0]();
    await tailPromise;
  });

  it("prints each real event frame (no 'type' field — id, seq, sessionId, kind, ts) as a JSON line, stripping the stream id, and stops on interrupt", async () => {
    const stream = new FakeStream();
    const client = { openStream: vi.fn(async () => stream) };
    const io = fakeIo();

    const tailPromise = runEventsTail(client, io);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Exact wire shape per docs/socket-api.md: the NotificationEvent object
    // itself with the stream's own multiplexing `id` merged in — NOT a
    // {type:"event", event:{...}} wrapper (do not normalize this).
    stream.emit("frame", { id: 11, seq: 1, sessionId: 42, kind: "attention", ts: 172 });
    expect(io.written.map((b) => b.toString())).toContain(
      `${JSON.stringify({ seq: 1, sessionId: 42, kind: "attention", ts: 172 })}\n`,
    );

    io.interruptHandlers[0]();
    await tailPromise;
    expect(stream.closed).toBe(true);
  });

  it("ignores non-event frames (e.g. a lone ack with no kind/seq)", async () => {
    const stream = new FakeStream();
    const client = { openStream: vi.fn(async () => stream) };
    const io = fakeIo();

    const tailPromise = runEventsTail(client, io);
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.emit("frame", { id: 11, type: "data", b64: "" });
    expect(io.written).toEqual([]);

    io.interruptHandlers[0]();
    await tailPromise;
  });

  it("propagates a failed events.subscribe (rejected stream.opened) as a thrown error instead of hanging", async () => {
    const stream = new FakeStream(Promise.reject(new Error("not permitted")));
    const client = { openStream: vi.fn(async () => stream) };
    const io = fakeIo();

    await expect(runEventsTail(client, io)).rejects.toThrow("not permitted");
  });
});

describe("runCommand", () => {
  describe("history (issue #213, roadmap 4.7)", () => {
    it("with no flags at all, queries with an empty body", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["history"], { client, io });
      expect(client.request).toHaveBeenCalledWith("events.query", {});
    });

    it("--session comes from the GLOBAL flag, not a command-specific one", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["history", "--session", "9"], { client, io });
      expect(client.request).toHaveBeenCalledWith("events.query", { sessionId: "9" });
    });

    it("forwards --kind/--since/--until/--limit/--cursor to events.query", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(
        [
          "history",
          "--kind",
          "title_change",
          "--since",
          "1000",
          "--until",
          "2000",
          "--limit",
          "5",
          "--cursor",
          "42",
        ],
        { client, io },
      );
      expect(client.request).toHaveBeenCalledWith("events.query", {
        kind: "title_change",
        since: 1000,
        until: 2000,
        limit: 5,
        cursor: 42,
      });
    });

    it("prints the JSON result, including persistenceEnabled, by default", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({ persistenceEnabled: false, events: [], nextCursor: null })),
      });
      const io = fakeIo();
      await runCommand(["history"], { client, io });
      expect(JSON.parse(io.written.join(""))).toEqual({
        persistenceEnabled: false,
        events: [],
        nextCursor: null,
      });
    });

    it("combines --session with other flags in the same request body", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["history", "--session", "3", "--kind", "todo"], { client, io });
      expect(client.request).toHaveBeenCalledWith("events.query", {
        sessionId: "3",
        kind: "todo",
      });
    });
  });
});

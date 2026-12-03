import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { runCommand } from "../../src/cli/core.mjs";
import { renderQrHalfBlocks } from "../../src/cli/device-pair-qr.mjs";

function fakeIo() {
  const out: string[] = [];
  const err: string[] = [];
  let interrupt: (() => void) | undefined;
  return {
    stdin: new EventEmitter(),
    stdout: { write: vi.fn((chunk: string) => out.push(String(chunk))) },
    stderr: { write: vi.fn((chunk: string) => err.push(String(chunk))) },
    out,
    err,
    getSize: () => ({ cols: 80, rows: 24 }),
    onResize: () => () => {},
    onInterrupt: (fn: () => void) => {
      interrupt = fn;
    },
    interrupt: () => interrupt?.(),
    setRawMode: vi.fn(),
    env: {},
    gitTarget: (): { repo?: string; branch?: string } => ({}),
  };
}

const START = {
  sessionId: "s-1",
  qrPayload: "WIFI:T:ADB;S:mullion-abcdefghij;P:ABCDEFGHIJ;;",
  qrMatrix: ["101", "010", "101"],
  expiresAt: "2026-12-03T00:02:00.000Z",
};

/** A client whose status op answers the given states in turn. */
function clientWith(states: Array<Record<string, unknown> | Error>) {
  const queue = [...states];
  return {
    tokenSource: "MULLION_AUTH_TOKEN",
    close: vi.fn(),
    openStream: vi.fn(),
    request: vi.fn(async (op: string) => {
      if (op === "device.qr-pairing.start") return START;
      if (op === "device.qr-pairing.cancel") return {};
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next instanceof Error) throw next;
      return next;
    }),
  };
}

describe("mullion device pair-qr (#3745)", () => {
  it("draws the code in half blocks with explicit colours and a quiet zone", () => {
    const text = renderQrHalfBlocks(["11", "11"]);
    const lines = text.split("\n");
    // 2 modules + 2×4 quiet zone = 10 rows → 5 lines of 10 cells.
    expect(lines).toHaveLength(5);
    expect(lines.every((l) => (l.match(/▀/g) ?? []).length === 10)).toBe(true);
    // The quiet zone is light on light; a dark module is black foreground.
    expect(lines[0]).toContain("\x1b[97;107m▀");
    expect(lines[2]).toContain("\x1b[30;40m▀");
    expect(text.endsWith("\x1b[0m")).toBe(true);
  });

  it("starts a session on --host, prints the code and reports the connected phone", async () => {
    vi.useFakeTimers();
    try {
      const client = clientWith([
        { sessionId: "s-1", state: "waiting" },
        { sessionId: "s-1", state: "pairing", deviceName: "Pixel 7a" },
        {
          sessionId: "s-1",
          state: "connected",
          deviceName: "Pixel 7a",
          device: { id: 9, name: "Pixel 7a" },
        },
      ]);
      const io = fakeIo();
      const run = runCommand(["device", "pair-qr", "--host", "h-pi"], { client, io });
      await vi.advanceTimersByTimeAsync(5000);
      expect(await run).toBe(0);
      expect(client.request).toHaveBeenCalledWith("device.qr-pairing.start", { hostId: "h-pi" });
      const printed = io.out.join("");
      expect(printed).toContain("▀");
      expect(printed).toContain("Pair device with QR code");
      expect(printed).toContain("Pairing Pixel 7a…");
      expect(printed).toContain("Paired and connected Pixel 7a (device 9).");
    } finally {
      vi.useRealTimers();
    }
  });

  it("exits non-zero when the code expires, and reads a forgotten session as expired", async () => {
    vi.useFakeTimers();
    try {
      const gone = Object.assign(new Error("QR pairing session not found"), { status: 404 });
      const client = clientWith([gone]);
      const io = fakeIo();
      const run = runCommand(["device", "pair-qr"], { client, io });
      await vi.advanceTimersByTimeAsync(2000);
      expect(await run).not.toBe(0);
      expect(io.err.join("")).toMatch(/expired/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the session on Ctrl-C", async () => {
    vi.useFakeTimers();
    try {
      const client = clientWith([{ sessionId: "s-1", state: "waiting" }]);
      const io = fakeIo();
      const run = runCommand(["device", "pair-qr"], { client, io });
      await vi.advanceTimersByTimeAsync(1500);
      io.interrupt();
      await vi.advanceTimersByTimeAsync(1500);
      expect(await run).toBe(0);
      expect(client.request).toHaveBeenCalledWith("device.qr-pairing.cancel", {
        sessionId: "s-1",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps stdout to the JSON document with --json (the code goes to stderr)", async () => {
    vi.useFakeTimers();
    try {
      const client = clientWith([
        { sessionId: "s-1", state: "connected", device: { id: 2, name: null } },
      ]);
      const io = fakeIo();
      const run = runCommand(["device", "pair-qr", "--json"], { client, io });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await run).toBe(0);
      expect(io.err.join("")).toContain("▀");
      expect(JSON.parse(io.out.join(""))).toMatchObject({ state: "connected" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects stray positionals", async () => {
    const io = fakeIo();
    expect(await runCommand(["device", "pair-qr", "extra"], { client: clientWith([]), io })).toBe(
      2,
    );
  });
});

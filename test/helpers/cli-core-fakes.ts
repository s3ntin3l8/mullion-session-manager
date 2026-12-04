// Fakes shared by the test/cli/core*.test.ts suites (issue #3700): a fake
// io, a fake event stream and a fake control-socket client, so each
// per-command suite drives runCommand without real I/O.
import { vi } from "vitest";
import { EventEmitter } from "node:events";

export function fakeIo() {
  const stdin = new EventEmitter();
  const written: Buffer[] = [];
  return {
    stdin,
    stdout: { write: vi.fn((chunk: Buffer | string) => written.push(Buffer.from(chunk))) },
    stderr: { write: vi.fn() },
    written,
    getSize: () => ({ cols: 80, rows: 24 }),
    resizeHandlers: [] as Array<() => void>,
    onResize(cb: () => void) {
      this.resizeHandlers.push(cb);
      return () => {
        this.resizeHandlers = this.resizeHandlers.filter((h) => h !== cb);
      };
    },
    interruptHandlers: [] as Array<() => void>,
    onInterrupt(cb: () => void) {
      this.interruptHandlers.push(cb);
    },
    setRawMode: vi.fn(),
    env: {},
    // Never read this checkout's real origin/branch: `mullion review` infers
    // its target from the cwd (see sendRelayOp in cli/core-relay.mjs).
    gitTarget: (): { repo?: string; branch?: string } => ({}),
  };
}

export class FakeStream extends EventEmitter {
  closed = false;
  sent: Array<{ op: string; body: unknown }> = [];
  opened: Promise<void>;
  constructor(opened: Promise<void> = Promise.resolve()) {
    super();
    this.opened = opened;
    // Same defensive catch client.mjs's real openStream() attaches — a
    // test that never awaits `opened` itself must not crash on Node's
    // unhandled-rejection default when a test deliberately rejects it.
    this.opened.catch(() => {});
  }
  send(op: string, body: unknown) {
    this.sent.push({ op, body });
  }
  close() {
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------
// runCommand — end-to-end dispatch with a fake client
// ---------------------------------------------------------------------------

export function fakeClient(overrides: Partial<{ request: unknown }> = {}): {
  tokenSource: string;
  /** The real client carries the socket it talks to — the `config` command
   * prints it. */
  socketPath?: string;
  close: ReturnType<typeof vi.fn>;
  request: unknown;
  openStream: ReturnType<typeof vi.fn>;
} {
  return {
    tokenSource: "MULLION_AUTH_TOKEN",
    close: vi.fn(),
    request: vi.fn(async () => ({ ok: true })),
    openStream: vi.fn(),
    ...overrides,
  };
}

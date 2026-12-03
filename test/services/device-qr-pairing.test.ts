import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QR_PAIRING_CONNECT_WAIT_MS,
  QR_PAIRING_POLL_MS,
  QR_PAIRING_RETAIN_MS,
  QrPairingSessions,
  qrMatrix,
  type QrPairingHostOps,
} from "../../src/services/device-qr-pairing.js";
import type { DiscoveredDevice } from "../../src/shared/types.js";

function phone(service: string, over: Partial<DiscoveredDevice> = {}): DiscoveredDevice {
  return {
    id: "Android.local",
    name: service,
    host: "192.168.1.5",
    pairingAddress: "192.168.1.5:41000",
    pairingServiceName: service,
    discoveredAt: "2026-12-03T00:00:00.000Z",
    ...over,
  };
}

const serviceOf = (payload: string) => /S:([^;]+);/.exec(payload)![1];

describe("QrPairingSessions", () => {
  let snapshot: DiscoveredDevice[];
  let ops: QrPairingHostOps<{ id: number }> & {
    discovered: ReturnType<typeof vi.fn>;
    pair: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
  };
  let sessions: QrPairingSessions<{ id: number }>;

  beforeEach(() => {
    vi.useFakeTimers();
    snapshot = [];
    ops = {
      discovered: vi.fn(async () => snapshot),
      pair: vi.fn(async () => {}),
      connect: vi.fn(async () => ({ id: 1 })),
    };
    sessions = new QrPairingSessions();
  });
  afterEach(() => {
    sessions.closeAll();
    vi.useRealTimers();
  });

  const tickFor = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it("encodes the payload as a square matrix", () => {
    const rows = qrMatrix("WIFI:T:ADB;S:mullion-abcdefghij;P:ABCDEFGHIJ;;");
    expect(rows.length).toBeGreaterThanOrEqual(21);
    expect(rows.every((r) => r.length === rows.length)).toBe(true);
  });

  it("a cancel during an in-flight pair connects nothing afterwards", async () => {
    let release!: () => void;
    ops.pair.mockImplementation(() => new Promise<void>((r) => (release = r)));
    const { sessionId, qrPayload } = sessions.start(ops);
    snapshot = [phone(serviceOf(qrPayload), { connectAddress: "192.168.1.5:42000" })];
    await tickFor(QR_PAIRING_POLL_MS);
    expect(ops.pair).toHaveBeenCalledTimes(1);
    expect(sessions.cancel(sessionId)).toBe(true);
    release();
    await tickFor(QR_PAIRING_POLL_MS * 3);
    expect(ops.connect).not.toHaveBeenCalled();
    expect(sessions.status(sessionId)).toBeUndefined();
  });

  it("pairs once, however many ticks see the phone while the pair runs", async () => {
    let release!: () => void;
    ops.pair.mockImplementation(() => new Promise<void>((r) => (release = r)));
    const { sessionId, qrPayload } = sessions.start(ops);
    snapshot = [phone(serviceOf(qrPayload), { connectAddress: "192.168.1.5:42000" })];
    await tickFor(QR_PAIRING_POLL_MS * 4);
    sessions.status(sessionId);
    expect(ops.pair).toHaveBeenCalledTimes(1);
    release();
    await tickFor(QR_PAIRING_POLL_MS);
    expect(sessions.status(sessionId)?.state).toBe("connected");
    expect(ops.connect).toHaveBeenCalledTimes(1);
  });

  it("fails when the paired phone never advertises its connect address", async () => {
    const { sessionId, qrPayload } = sessions.start(ops);
    snapshot = [phone(serviceOf(qrPayload))];
    await tickFor(QR_PAIRING_POLL_MS);
    expect(sessions.status(sessionId)?.state).toBe("pairing");
    snapshot = [];
    await tickFor(QR_PAIRING_CONNECT_WAIT_MS + QR_PAIRING_POLL_MS);
    const status = sessions.status(sessionId);
    expect(status?.state).toBe("failed");
    expect(status?.error).toMatch(/connect address/);
  });

  it("fails a pairing whose host stops answering, and frees its slot", async () => {
    const { sessionId, qrPayload } = sessions.start(ops);
    snapshot = [phone(serviceOf(qrPayload))];
    await tickFor(QR_PAIRING_POLL_MS);
    expect(sessions.status(sessionId)?.state).toBe("pairing");
    // An agent restart between the pair and the connect advertisement.
    ops.discovered.mockRejectedValue(new Error("agent did not answer"));
    await tickFor(QR_PAIRING_CONNECT_WAIT_MS + QR_PAIRING_POLL_MS);
    expect(sessions.status(sessionId)?.state).toBe("failed");
    await tickFor(QR_PAIRING_RETAIN_MS);
    expect(sessions.size).toBe(0);
  });

  it("fails a pair that never returns, without a status read", async () => {
    ops.pair.mockImplementation(() => new Promise<void>(() => {}));
    const { sessionId, qrPayload } = sessions.start(ops);
    snapshot = [phone(serviceOf(qrPayload), { connectAddress: "192.168.1.5:42000" })];
    await tickFor(QR_PAIRING_CONNECT_WAIT_MS + QR_PAIRING_POLL_MS * 2);
    // The interval alone ended it: retention then drops it.
    await tickFor(QR_PAIRING_RETAIN_MS);
    expect(sessions.status(sessionId)).toBeUndefined();
    expect(ops.connect).not.toHaveBeenCalled();
  });

  it("lets a connect that outlives the deadline finish as connected", async () => {
    let release!: (d: { id: number }) => void;
    ops.connect.mockImplementation(() => new Promise((r) => (release = r)));
    const { sessionId, qrPayload } = sessions.start(ops);
    snapshot = [phone(serviceOf(qrPayload), { connectAddress: "192.168.1.5:42000" })];
    await tickFor(QR_PAIRING_POLL_MS);
    await tickFor(QR_PAIRING_CONNECT_WAIT_MS * 2);
    expect(sessions.status(sessionId)?.state).toBe("pairing");
    release({ id: 4 });
    await tickFor(QR_PAIRING_POLL_MS);
    expect(sessions.status(sessionId)).toMatchObject({ state: "connected", device: { id: 4 } });
  });

  it("keeps waiting through a snapshot read that failed", async () => {
    ops.discovered.mockRejectedValueOnce(new Error("agent did not answer"));
    const { sessionId, qrPayload } = sessions.start(ops);
    await tickFor(QR_PAIRING_POLL_MS);
    expect(sessions.status(sessionId)?.state).toBe("waiting");
    snapshot = [phone(serviceOf(qrPayload), { connectAddress: "192.168.1.5:42000" })];
    await tickFor(QR_PAIRING_POLL_MS * 2);
    expect(sessions.status(sessionId)?.state).toBe("connected");
  });

  it("names the phone by its model, never by the session's own service name", async () => {
    const { sessionId, qrPayload } = sessions.start(ops);
    snapshot = [phone(serviceOf(qrPayload))];
    await tickFor(QR_PAIRING_POLL_MS);
    expect(sessions.status(sessionId)?.deviceName).toBeUndefined();
    snapshot = [
      phone(serviceOf(qrPayload), { connectAddress: "192.168.1.5:42000", model: "Pixel 8" }),
    ];
    await tickFor(QR_PAIRING_POLL_MS);
    expect(ops.connect).toHaveBeenCalledWith("192.168.1.5:42000", "Pixel 8");
  });

  it("reports a failed connect, and forgets a finished session after a while", async () => {
    ops.connect.mockRejectedValue(new Error("device 3 is already active for address x"));
    const { sessionId, qrPayload } = sessions.start(ops);
    snapshot = [phone(serviceOf(qrPayload), { connectAddress: "192.168.1.5:42000" })];
    await tickFor(QR_PAIRING_POLL_MS);
    expect(sessions.status(sessionId)).toMatchObject({ state: "failed", error: /already active/ });
    await tickFor(QR_PAIRING_RETAIN_MS);
    expect(sessions.status(sessionId)).toBeUndefined();
  });

  it("stops every timer on closeAll", async () => {
    sessions.start(ops);
    sessions.start(ops);
    sessions.closeAll();
    expect(sessions.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

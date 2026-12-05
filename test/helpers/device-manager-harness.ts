import { EventEmitter } from "node:events";
import { vi } from "vitest";
import type { DeviceManager } from "../../src/services/device-manager.js";

/**
 * Shared, stateless helpers for the DeviceManager suites
 * (test/services/device-manager*.test.ts). The module mocks and their mutable
 * state stay in each suite: vi.mock is hoisted per file, and the tests reassign
 * that state directly.
 */

export type MockChild = EventEmitter & {
  stdout?: EventEmitter;
  kill: (signal?: string) => boolean;
  exitCode: number | null;
  signalCode: string | null;
};
export function createMockChild(): MockChild {
  const ee = new EventEmitter() as MockChild;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.kill = vi.fn(() => true);
  return ee;
}

export async function waitForStatus(
  manager: DeviceManager,
  id: string,
  status: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = manager.get(id)?.toInfo();
    if (info?.status === status) return;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for device ${id} to reach status "${status}" (last: ${info?.status})`,
      );
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** spawn()'s own catch block flips `status` to "error" BEFORE awaiting
 * teardownProcess() (see that method's own comment) — so a test that has
 * only awaited waitForStatus(..., "error") has no guarantee teardown
 * (marker removal, the stopDeviceScope() call) has actually finished yet.
 * Usually fast enough not to matter, but under heavy parallel-suite load
 * the gap is observable — poll rather than assert once. */
export async function waitForCondition(
  predicate: () => boolean,
  description: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for: ${description}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

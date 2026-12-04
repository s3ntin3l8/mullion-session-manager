import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bundleSyncMock,
  cgroupInventoryMock,
  childProcessMock,
  createPtyManagerFixture,
  destroyPtyManagerFixture,
  fakePtyChildren,
  nodePtyMock,
  resetPtyManagerMocks,
  waitForSpawn,
} from "../helpers/pty-manager-harness.js";
import type { PtyManagerFixture } from "../helpers/pty-manager-harness.js";

vi.mock("node-pty", () => nodePtyMock());
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncMock());
vi.mock("node:child_process", async (importOriginal) => childProcessMock(await importOriginal()));
vi.mock("../../src/services/cgroup-inventory.js", () => cgroupInventoryMock());

const { PtyManager } = await import("../../src/services/pty-manager.js");

describe("terminal size floor", () => {
  let fixture: PtyManagerFixture;

  beforeEach(() => {
    resetPtyManagerMocks();
    fixture = createPtyManagerFixture(PtyManager);
  });

  afterEach(async () => {
    await destroyPtyManagerFixture(fixture);
  });

  it("clamps each dimension independently on resize", async () => {
    const session = fixture.manager.getOrCreate({
      id: "1",
      cwd: "/tmp",
      command: "bash",
      cols: 80,
      rows: 24,
    });
    await waitForSpawn(session);
    const { resizeSpy } = fakePtyChildren[0];

    session.resize(20, 5);
    expect(resizeSpy).toHaveBeenLastCalledWith(40, 5);
    expect(session.size).toEqual({ cols: 40, rows: 5 });

    session.resize(20, 2);
    expect(resizeSpy).toHaveBeenLastCalledWith(40, 4);
    expect(session.size).toEqual({ cols: 40, rows: 4 });
  });
});

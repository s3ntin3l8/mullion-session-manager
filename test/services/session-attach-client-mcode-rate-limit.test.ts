// An mcode session's quota failure, read off its terminal, reaches the session
// as a rate-limit stop_failure (mcode-rate-limit.ts). mcode fires no hook for a
// failed turn, so without this a quota-exhausted worker sat at "generating".

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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

vi.mock("node-pty", () => nodePtyMock());
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncMock());
vi.mock("node:child_process", async (importOriginal) => childProcessMock(await importOriginal()));
vi.mock("../../src/services/cgroup-inventory.js", () => cgroupInventoryMock());

const { PtyManager } = await import("../../src/services/pty-manager.js");
const { NUDGE_REPAINT_GRACE_MS } = await import("../../src/services/redraw-nudge.js");

const title = (text: string): string => `\x1b]0;${text}\x07`;
const FAILED_TITLE = title("Failed | You are working task 1678788 (GitHub issue #671) a | MCode");
const READY_TITLE = title("Ready | You are working task 1678788 (GitHub issue #671) a | MCode");
const WORKING_TITLE = title("Working | You are working task 1678788 (GitHub issue #671) a | MCode");
const QUOTA_SCREEN =
  "\x1b[31mUsage limit reached.\r\nCode: 42212\r\n" +
  "Check /usage or switch provider, then resend the message. Your prompt is preserved.\x1b[39m\r\n";

describe("PtyManager mcode rate-limit detection", () => {
  let sessionsDir: string;
  let manager: InstanceType<typeof PtyManager>;

  beforeEach(() => {
    resetPtyManagerMocks();
    ({ sessionsDir, manager } = createPtyManagerFixture(PtyManager));
  });

  afterEach(async () => {
    await destroyPtyManagerFixture({ sessionsDir, manager });
  });

  async function spawn(command: string) {
    const session = manager.getOrCreate({ id: "1", cwd: "/tmp", command, cols: 80, rows: 24 });
    await waitForSpawn(session);
    // mcode titles itself before any turn runs; a session whose FIRST title is
    // already Failed is treated as a pre-existing failure.
    fakePtyChildren[0].emitData(READY_TITLE);
    return session;
  }

  function stopFailures(session: Awaited<ReturnType<typeof spawn>>) {
    return session.getEvents().filter((e) => e.kind === "stop_failure");
  }

  it("turns a Failed title with mcode's usage-limit notice into a rate-limit stop_failure", async () => {
    const session = await spawn("mcode");
    fakePtyChildren[0].emitData(WORKING_TITLE);
    expect(session.toInfo().errorState).toBe("idle");

    fakePtyChildren[0].emitData(QUOTA_SCREEN + FAILED_TITLE);

    expect(session.toInfo()).toMatchObject({ errorState: "api_error", errorDetail: "rate_limit" });
    expect(stopFailures(session)).toHaveLength(1);
    expect(stopFailures(session)[0].payload).toMatchObject({
      error: "Usage limit reached. (mcode error code 42212)",
    });
  });

  it("reports the failed turn once, however often mcode repaints it", async () => {
    const session = await spawn("mcode");
    fakePtyChildren[0].emitData(QUOTA_SCREEN + FAILED_TITLE);
    fakePtyChildren[0].emitData(QUOTA_SCREEN);
    fakePtyChildren[0].emitData(QUOTA_SCREEN + FAILED_TITLE);

    expect(stopFailures(session)).toHaveLength(1);
  });

  it("still rings the apiError ping: the triggering chunk does not cancel its own report", async () => {
    // The report is emitted after the chunk's own cancelDeferred("apiError"),
    // so the deferred ping it schedules survives that chunk and confirms.
    const session = await spawn("mcode");
    fakePtyChildren[0].emitData(QUOTA_SCREEN + FAILED_TITLE);

    session.tick(Date.now() + 5_000);

    const apiErrorPings = session
      .getEvents()
      .filter((e) => e.kind === "attention" && e.payload?.signal === "apiError");
    expect(apiErrorPings).toHaveLength(1);
  });

  it("does not report a Failed screen that Mullion's own redraw repainted", async () => {
    // A restart's reattach calls requestRedraw(), and mcode repaints an old
    // Failed turn; that must not re-arm the grace window.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const session = await spawn("mcode");
      // Flush the spawn-time nudge: redraw-nudge.ts's dip (300 ms), restore
      // (400 ms) and repaint grace.
      await vi.advanceTimersByTimeAsync(300 + 400 + NUDGE_REPAINT_GRACE_MS);

      session.requestRedraw();
      fakePtyChildren[0].emitData(QUOTA_SCREEN + FAILED_TITLE);

      expect(session.toInfo().errorState).toBe("idle");
      expect(stopFailures(session)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not feed the detector a title restored after a restart (#4331)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await spawn("mcode");
      fakePtyChildren[0].emitData(WORKING_TITLE);
      manager.killAll();
      manager = new PtyManager({ sessionsDir });
      const session = manager.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "mcode",
        cols: 80,
        rows: 24,
      });
      await waitForSpawn(session);
      // Past the spawn-time redraw nudge, which would mute the detector anyway.
      await vi.advanceTimersByTimeAsync(300 + 400 + NUDGE_REPAINT_GRACE_MS);

      // The screen repaints before the title does. The first LIVE title is
      // already Failed, so it is a pre-existing failure; a restored "Working"
      // title, had the detector seen it, would make it look like a new one.
      fakePtyChildren.at(-1)!.emitData(QUOTA_SCREEN);
      fakePtyChildren.at(-1)!.emitData(FAILED_TITLE);

      expect(session.toInfo().lastTitle).toContain("Failed");
      expect(stopFailures(session)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not count a synthesized stop_failure as a delivered hook", async () => {
    const session = await spawn("mcode");
    fakePtyChildren[0].emitData(QUOTA_SCREEN + FAILED_TITLE);

    expect(session.toInfo().errorState).toBe("api_error");
    expect(manager.areHooksProven("1")).toBe(false);
  });

  it("ignores the same screen in a session that is not mcode", async () => {
    const session = await spawn("bash");
    fakePtyChildren[0].emitData(QUOTA_SCREEN + FAILED_TITLE);

    expect(session.toInfo().errorState).toBe("idle");
    expect(stopFailures(session)).toHaveLength(0);
  });
});

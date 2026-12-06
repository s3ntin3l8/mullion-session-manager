import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IosSyslog,
  SYSLOG_MAX_PARTIAL_CHARS,
  SYSLOG_REATTACH_NOTICE,
  SYSLOG_STOP_GRACE_MS,
  createIosSyslog,
  type SyslogProcess,
} from "../../../src/services/device-drivers/ios-syslog.js";

class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  killed = false;
  signals: Array<string | undefined> = [];
  kill(signal?: string) {
    this.killed = true;
    this.signals.push(signal);
  }
  write(s: string) {
    this.stdout.emit("data", Buffer.from(s));
  }
}

function setup(maxLines?: number) {
  const procs: FakeProc[] = [];
  const calls: Array<[string, string[]]> = [];
  const spawner = (cmd: string, args: string[]) => {
    calls.push([cmd, args]);
    const p = new FakeProc();
    procs.push(p);
    return p as unknown as SyslogProcess;
  };
  return { procs, calls, log: new IosSyslog({ path: "/bin/pmd3", spawner, maxLines }) };
}

describe("IosSyslog", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("spawns with an argv array and tails written lines, joining split chunks", () => {
    const { log, procs, calls } = setup();
    log.start("U1");
    expect(calls[0]).toEqual(["/bin/pmd3", ["syslog", "live", "--udid", "U1"]]);
    procs[0].write("one\ntw");
    procs[0].write("o\nthree\n");
    expect(log.tail()).toBe("one\ntwo\nthree");
  });

  it("honours lines and a case-insensitive filter", () => {
    const { log, procs } = setup();
    log.start("U1");
    procs[0].write("Alpha\nbeta\nALPHA two\ngamma\n");
    expect(log.tail({ lines: 2 })).toBe("ALPHA two\ngamma");
    expect(log.tail({ filter: "alpha" })).toBe("Alpha\nALPHA two");
    expect(log.tail({ filter: "alpha", lines: 1 })).toBe("ALPHA two");
  });

  it("drops the oldest lines past the cap", () => {
    const { log, procs } = setup(3);
    log.start("U1");
    procs[0].write("1\n2\n3\n4\n5\n");
    expect(log.tail()).toBe("3\n4\n5");
  });

  it("respawns 5 s after an unexpected exit and flags the gap", () => {
    const { log, procs } = setup();
    log.start("U1");
    procs[0].write("before\n");
    procs[0].emit("exit");
    expect(log.tail()).toBe(`${SYSLOG_REATTACH_NOTICE}\nbefore`);
    expect(log.tail({ lines: 1 })).toBe(SYSLOG_REATTACH_NOTICE);
    vi.advanceTimersByTime(4999);
    expect(procs).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(procs).toHaveLength(2);
    procs[1].write("after\n");
    expect(log.tail()).toBe("before\nafter");
  });

  it("keeps retrying when the spawn itself errors", () => {
    const { log, procs } = setup();
    log.start("U1");
    procs[0].emit("error", new Error("ENOENT"));
    procs[0].emit("exit");
    vi.advanceTimersByTime(5000);
    expect(procs).toHaveLength(2);
  });

  it("stop() kills the process and prevents respawn", () => {
    const { log, procs } = setup();
    log.start("U1");
    log.stop();
    expect(procs[0].killed).toBe(true);
    procs[0].emit("exit");
    vi.advanceTimersByTime(60_000);
    expect(procs).toHaveLength(1);
    expect(log.tail()).not.toContain(SYSLOG_REATTACH_NOTICE);
  });

  it("stop() during the restart wait cancels the respawn", () => {
    const { log, procs } = setup();
    log.start("U1");
    procs[0].emit("exit");
    log.stop();
    vi.advanceTimersByTime(60_000);
    expect(procs).toHaveLength(1);
  });

  it("defaults to the last 200 lines", () => {
    const { log, procs } = setup();
    log.start("U1");
    procs[0].write(Array.from({ length: 300 }, (_, i) => `l${i}`).join("\n") + "\n");
    const out = log.tail().split("\n");
    expect(out).toHaveLength(200);
    expect(out[0]).toBe("l100");
  });

  it("SIGKILLs a stream that ignores SIGTERM after the grace period", () => {
    const { log, procs } = setup();
    log.start("U1");
    log.stop();
    expect(procs[0].signals).toEqual(["SIGTERM"]);
    vi.advanceTimersByTime(SYSLOG_STOP_GRACE_MS);
    expect(procs[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("does not SIGKILL a stream that exited after SIGTERM", () => {
    const { log, procs } = setup();
    log.start("U1");
    log.stop();
    procs[0].emit("exit");
    vi.advanceTimersByTime(SYSLOG_STOP_GRACE_MS);
    expect(procs[0].signals).toEqual(["SIGTERM"]);
  });

  it("bounds a partial line that never ends", () => {
    const { log, procs } = setup();
    log.start("U1");
    procs[0].write("x".repeat(SYSLOG_MAX_PARTIAL_CHARS + 500));
    procs[0].write("\n");
    expect(log.tail()).toHaveLength(SYSLOG_MAX_PARTIAL_CHARS);
  });

  it("start() for another udid replaces the stream", () => {
    const { log, procs, calls } = setup();
    log.start("U1");
    log.start("U1");
    expect(procs).toHaveLength(1);
    log.start("U2");
    expect(procs[0].killed).toBe(true);
    expect(calls[1][1]).toEqual(["syslog", "live", "--udid", "U2"]);
  });
});

describe("createIosSyslog", () => {
  it("returns null without a configured path", () => {
    expect(createIosSyslog({ DEVICE_IOS_PYMOBILEDEVICE3_PATH: "" })).toBeNull();
    expect(createIosSyslog({ DEVICE_IOS_PYMOBILEDEVICE3_PATH: "  " })).toBeNull();
  });
  it("builds an IosSyslog when configured", () => {
    expect(createIosSyslog({ DEVICE_IOS_PYMOBILEDEVICE3_PATH: "/x" })).toBeInstanceOf(IosSyslog);
  });
});

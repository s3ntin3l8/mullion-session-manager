import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// A physical iPhone's device log, streamed by `pymobiledevice3 syslog live`
// (an optional host tool). Nothing constructs this yet; the physical driver's
// `logs()` will call `tail`.

/** The slice of a child process the stream needs. */
export interface SyslogProcess {
  stdout: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown } | null;
  on(event: "exit", cb: () => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type SyslogSpawner = (command: string, args: string[]) => SyslogProcess;

const defaultSpawner: SyslogSpawner = (command, args) =>
  spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] }) as unknown as SyslogProcess;

export const SYSLOG_BUFFER_LINES = 2000;
/** What `tail` returns when the caller gives no `lines`; matches the Android driver's logcat default. */
export const SYSLOG_DEFAULT_TAIL_LINES = 200;
/** Grace between SIGTERM and SIGKILL when stopping the stream. */
export const SYSLOG_STOP_GRACE_MS = 2000;
/** A partial line longer than this is trimmed to its tail, so one newline-free blob can't grow unbounded. */
export const SYSLOG_MAX_PARTIAL_CHARS = 64 * 1024;

// Children that have not exited yet, SIGKILLed when Mullion itself exits.
const liveProcs = new Set<SyslogProcess>();
let exitHookRegistered = false;
function trackForExit(proc: SyslogProcess): void {
  liveProcs.add(proc);
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("exit", () => {
    for (const p of liveProcs) {
      try {
        p.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  });
}
export const SYSLOG_RESTART_MS = 5000;
export const SYSLOG_REATTACH_NOTICE = "[syslog stream is reattaching to the device]";

export interface IosSyslogOptions {
  /** Absolute path to the pymobiledevice3 binary. */
  path: string;
  spawner?: SyslogSpawner;
  maxLines?: number;
  restartMs?: number;
}

export class IosSyslog {
  private readonly path: string;
  private readonly spawner: SyslogSpawner;
  private readonly maxLines: number;
  private readonly restartMs: number;
  private lines: string[] = [];
  private partial = "";
  private udid: string | null = null;
  private proc: SyslogProcess | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: IosSyslogOptions) {
    this.path = opts.path;
    this.spawner = opts.spawner ?? defaultSpawner;
    this.maxLines = opts.maxLines ?? SYSLOG_BUFFER_LINES;
    this.restartMs = opts.restartMs ?? SYSLOG_RESTART_MS;
  }

  /** Begin streaming `udid`'s log; a no-op while that device is already wanted. */
  start(udid: string): void {
    if (this.udid === udid) return;
    this.stop();
    this.udid = udid;
    this.lines = [];
    this.partial = "";
    this.spawnProcess();
  }

  /** Stop streaming and never respawn. The buffer is kept for a final `tail`. */
  stop(): void {
    this.udid = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // already gone
      }
      // A stream that ignores SIGTERM would keep running beside the next start().
      const killTimer = setTimeout(() => {
        if (!liveProcs.has(proc)) return;
        try {
          proc.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, SYSLOG_STOP_GRACE_MS);
      killTimer.unref?.();
    }
  }

  /**
   * The last `lines` lines (200 when omitted, like the Android driver), keeping those containing `filter` (case-insensitive).
   * While the stream is down one notice line is prepended, counted within `lines`.
   */
  tail({ lines, filter }: { lines?: number; filter?: string } = {}): string {
    let out = this.lines;
    if (filter) {
      const needle = filter.toLowerCase();
      out = out.filter((l) => l.toLowerCase().includes(needle));
    }
    const notice = this.udid !== null && this.proc === null;
    const want = lines !== undefined && lines >= 0 ? lines : SYSLOG_DEFAULT_TAIL_LINES;
    const cap = notice && want > 0 ? want - 1 : want;
    out = cap === 0 ? [] : out.slice(-cap);
    if (notice && want > 0) out.unshift(SYSLOG_REATTACH_NOTICE);
    return out.join("\n");
  }

  private spawnProcess(): void {
    const udid = this.udid;
    if (udid === null) return;
    let proc: SyslogProcess;
    try {
      proc = this.spawner(this.path, ["syslog", "live", "--udid", udid]);
    } catch {
      this.scheduleRestart();
      return;
    }
    this.proc = proc;
    this.partial = "";
    trackForExit(proc);
    let ended = false;
    const onEnd = () => {
      liveProcs.delete(proc);
      if (ended) return;
      ended = true;
      if (this.proc !== proc) return; // stopped or replaced
      this.proc = null;
      this.scheduleRestart();
    };
    const text = new StringDecoder("utf8");
    proc.stdout?.on("data", (chunk) => {
      if (this.proc === proc) this.push(text.write(chunk as Buffer));
    });
    proc.on("exit", onEnd);
    proc.on("error", onEnd);
  }

  private scheduleRestart(): void {
    if (this.udid === null || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.spawnProcess();
    }, this.restartMs);
    this.timer.unref?.();
  }

  private push(text: string): void {
    const parts = (this.partial + text).split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    if (this.partial.length > SYSLOG_MAX_PARTIAL_CHARS) {
      this.partial = this.partial.slice(-SYSLOG_MAX_PARTIAL_CHARS);
    }
    for (const l of parts) if (l !== "") this.lines.push(l);
    if (this.lines.length > this.maxLines) this.lines.splice(0, this.lines.length - this.maxLines);
  }
}

/** Null when pymobiledevice3 isn't configured, so the `logs` action stays unsupported. */
export function createIosSyslog(
  config: { DEVICE_IOS_PYMOBILEDEVICE3_PATH: string },
  spawner?: SyslogSpawner,
): IosSyslog | null {
  const path = config.DEVICE_IOS_PYMOBILEDEVICE3_PATH.trim();
  return path ? new IosSyslog({ path, spawner }) : null;
}

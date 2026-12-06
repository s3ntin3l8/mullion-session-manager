import { spawn } from "node:child_process";

// A physical iPhone's device log, streamed by `pymobiledevice3 syslog live`
// (an optional host tool). Nothing constructs this yet; the physical driver's
// `logs()` will call `tail`.

/** The slice of a child process the stream needs. */
export interface SyslogProcess {
  stdout: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown } | null;
  on(event: "exit", cb: () => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  kill(): unknown;
}

export type SyslogSpawner = (command: string, args: string[]) => SyslogProcess;

const defaultSpawner: SyslogSpawner = (command, args) =>
  spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] }) as unknown as SyslogProcess;

export const SYSLOG_BUFFER_LINES = 2000;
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
        proc.kill();
      } catch {
        // already gone
      }
    }
  }

  /** The last `lines` lines (all when omitted), keeping those containing `filter` (case-insensitive). */
  tail({ lines, filter }: { lines?: number; filter?: string } = {}): string {
    let out = this.lines;
    if (filter) {
      const needle = filter.toLowerCase();
      out = out.filter((l) => l.toLowerCase().includes(needle));
    }
    if (lines !== undefined && lines >= 0) out = lines === 0 ? [] : out.slice(-lines);
    else out = out.slice();
    if (this.udid !== null && this.proc === null) out.unshift(SYSLOG_REATTACH_NOTICE);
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
    let ended = false;
    const onEnd = () => {
      if (ended) return;
      ended = true;
      if (this.proc !== proc) return; // stopped or replaced
      this.proc = null;
      this.scheduleRestart();
    };
    proc.stdout?.on("data", (chunk) => {
      if (this.proc === proc) this.push(chunk.toString());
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

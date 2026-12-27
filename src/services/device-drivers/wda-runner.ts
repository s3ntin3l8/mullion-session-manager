import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import type { Readable } from "node:stream";
import { DeviceActionError } from "./types.js";
import { connectToDevicePort } from "./usbmux.js";

// Starts WebDriverAgent on a USB-attached iPhone (xcodebuild test-without-building
// against the operator's own prebuilt .xctestrun) and exposes its HTTP port on a
// loopback listener that tunnels through usbmuxd. Mullion never builds or signs
// WDA and never performs the human steps below; it only names them.

const WDA_DEVICE_PORT = 8100;
const DEFAULT_START_TIMEOUT_MS = 90_000;
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_STOP_GRACE_MS = 5_000;
const OUTPUT_TAIL_BYTES = 8 * 1024;

/** The slice of a child process the runner needs; tests inject a fake. */
export interface WdaProcess {
  stdout: Readable | null;
  stderr: Readable | null;
  /** Kills the whole process group, not just the xcodebuild leader. */
  kill(signal?: NodeJS.Signals): void;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (err: Error) => void): this;
}

export type WdaSpawner = (command: string, args: string[]) => WdaProcess;

export interface WdaRunnerOptions {
  /** Path to the operator-built .xctestrun (DEVICE_IOS_WDA_XCTESTRUN). */
  xctestrun: string;
  spawner?: WdaSpawner;
  /** Opens the tunnel to the device's WDA port; defaults to usbmuxd. */
  connect?: (udid: string, port: number) => Promise<net.Socket>;
  startTimeoutMs?: number;
  pollIntervalMs?: number;
  /** How long stop() waits for xcodebuild to exit before SIGKILL (and again after). */
  stopGraceMs?: number;
}

const defaultSpawner: WdaSpawner = (command, args) => {
  // argv array, never a shell. detached makes the child a group leader so
  // stop() can take down xcodebuild together with its helpers.
  const child = spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const proc = child as unknown as WdaProcess;
  proc.kill = (signal: NodeJS.Signals = "SIGTERM") => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // already gone
    }
  };
  return proc;
};

interface HumanStep {
  pattern: RegExp;
  message: string;
}

// Order matters: the first match wins.
const HUMAN_STEPS: HumanStep[] = [
  {
    pattern: /invalid code signature|has not been explicitly trusted/i,
    message:
      "The developer profile is not trusted on the iPhone: trust the profile in Settings → General → VPN & Device Management, then try again.",
  },
  {
    pattern: /developer mode[^\n]*(disabled|not enabled|turned off|is off)/i,
    message:
      "Developer Mode is disabled on the iPhone: turn it on in Settings → Privacy & Security → Developer Mode and restart the phone, then try again.",
  },
  {
    pattern: /UI Automation[^\n]*(disabled|not enabled|turned off|is off)/i,
    message:
      "UI Automation is disabled on the iPhone: Settings → Developer → Enable UI Automation, then try again.",
  },
  {
    pattern: /device is locked|is locked|unlock the device|passcode protected/i,
    message: "The iPhone is locked: unlock it (and keep it awake) on the phone, then try again.",
  },
];

export function detectHumanStep(output: string): string | undefined {
  return HUMAN_STEPS.find((s) => s.pattern.test(output))?.message;
}

function getStatus(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/status", timeout: timeoutMs, agent: false },
      (res) => {
        res.resume();
        resolve((res.statusCode ?? 500) < 500);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

export class WdaRunner {
  private readonly spawner: WdaSpawner;
  private readonly connect: (udid: string, port: number) => Promise<net.Socket>;
  private readonly startTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly stopGraceMs: number;
  private generation = 0;
  private lastTunnelError: Error | undefined;
  private exitPromise: Promise<void> | undefined;
  private proc: WdaProcess | undefined;
  private server: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  private readonly exits = new EventEmitter();
  private stopping = false;
  private _port: number | undefined;

  constructor(private readonly options: WdaRunnerOptions) {
    this.spawner = options.spawner ?? defaultSpawner;
    this.connect = options.connect ?? ((udid, port) => connectToDevicePort(udid, port));
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  }

  /** Loopback base URL once started, e.g. http://127.0.0.1:51234. */
  get baseUrl(): string | undefined {
    return this._port === undefined ? undefined : `http://127.0.0.1:${this._port}`;
  }

  /** Called once if the xcodebuild process ends without stop() having been called. */
  onExit(listener: (reason: string) => void): void {
    this.exits.on("exit", listener);
  }

  async start(udid: string): Promise<string> {
    if (this.proc) throw new Error("WdaRunner already started");
    if (!this.options.xctestrun) {
      throw new DeviceActionError(409, "DEVICE_IOS_WDA_XCTESTRUN is not set on this host");
    }
    this.stopping = false;
    this.lastTunnelError = undefined;
    const generation = ++this.generation;
    let output = "";
    let failure: DeviceActionError | undefined;
    let exited: string | undefined;
    let wake: (() => void) | undefined;
    const poke = () => wake?.();

    const proc = this.spawner("xcodebuild", [
      "test-without-building",
      "-xctestrun",
      this.options.xctestrun,
      "-destination",
      `id=${udid}`,
    ]);
    this.proc = proc;
    let markExited: () => void = () => {};
    this.exitPromise = new Promise<void>((resolve) => {
      markExited = resolve;
    });
    const onData = (text: StringDecoder) => (chunk: Buffer | string) => {
      output = (output + text.write(chunk as Buffer)).slice(-OUTPUT_TAIL_BYTES);
      const step = detectHumanStep(output);
      if (step && !failure) {
        failure = new DeviceActionError(409, step);
        poke();
      }
    };
    proc.stdout?.on("data", onData(new StringDecoder("utf8")));
    proc.stderr?.on("data", onData(new StringDecoder("utf8")));
    proc.once("error", (err) => {
      markExited();
      if (generation !== this.generation) return;
      exited ??= `could not run xcodebuild: ${err.message}`;
      poke();
    });
    proc.once("exit", (code, signal) => {
      markExited();
      if (generation !== this.generation) return;
      const reason = `xcodebuild exited (${signal ?? `code ${String(code)}`})`;
      exited ??= reason;
      poke();
      if (!this.stopping) {
        this.exits.emit("exit", reason);
        void this.stop();
      }
    });

    try {
      await this.listen(udid);
      const port = this._port as number;
      const deadline = Date.now() + this.startTimeoutMs;
      for (;;) {
        if (failure) throw failure;
        if (exited) {
          throw new DeviceActionError(
            502,
            `WebDriverAgent did not start: ${exited}. Last output: ${output.slice(-500).trim()}`,
          );
        }
        if (await getStatus(port, Math.min(2000, this.startTimeoutMs))) {
          // A human-needed message may have landed while the probe ran.
          if (failure) throw failure;
          return this.baseUrl as string;
        }
        const left = deadline - Date.now();
        if (left <= 0) {
          throw new DeviceActionError(
            504,
            `WebDriverAgent did not answer /status within ${Math.round(this.startTimeoutMs / 1000)} s${this.tunnelErrorSuffix()}`,
          );
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.min(this.pollIntervalMs, left));
          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        wake = undefined;
      }
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private tunnelErrorSuffix(): string {
    const err = this.lastTunnelError as Error | undefined;
    return err ? ` (last tunnel error: ${err.message})` : "";
  }

  private listen(udid: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((client) => {
        this.sockets.add(client);
        client.on("close", () => this.sockets.delete(client));
        client.on("error", () => client.destroy());
        // Buffer client bytes until the tunnel is up.
        client.pause();
        this.connect(udid, WDA_DEVICE_PORT).then(
          (device) => {
            this.sockets.add(device);
            device.on("close", () => {
              this.sockets.delete(device);
              client.destroy();
            });
            device.on("error", () => device.destroy());
            client.on("close", () => device.destroy());
            client.pipe(device);
            device.pipe(client);
            client.resume();
          },
          (err: unknown) => {
            this.lastTunnelError = err instanceof Error ? err : new Error(String(err));
            client.destroy();
          },
        );
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        this._port = (server.address() as net.AddressInfo).port;
        this.server = server;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const proc = this.proc;
    const server = this.server;
    this.proc = undefined;
    this.server = undefined;
    this._port = undefined;
    const exitPromise = this.exitPromise;
    this.exitPromise = undefined;
    proc?.kill("SIGTERM");
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (proc && exitPromise) {
      // Wait for the process to actually go so a restart cannot race it for
      // device port 8100; escalate to SIGKILL once, then stop waiting.
      const waitFor = (ms: number) =>
        new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), ms);
          t.unref();
          void exitPromise.then(() => {
            clearTimeout(t);
            resolve(true);
          });
        });
      if (!(await waitFor(this.stopGraceMs))) {
        proc.kill("SIGKILL");
        await waitFor(this.stopGraceMs);
      }
    }
  }
}

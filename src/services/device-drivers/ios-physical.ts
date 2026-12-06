import { pngDimensions } from "../screenshot-image.js";
import { isOpenableUrl } from "./actions.js";
import type { IosSyslog } from "./ios-syslog.js";
import {
  DeviceActionError,
  type DeviceActionName,
  type DeviceButton,
  type DeviceDriver,
  type DeviceInfo,
  type DeviceInput,
  type DeviceLiveStatus,
  type DeviceVideoPacket,
  type Unsubscribe,
} from "./types.js";
import type { WdaClient } from "./wda-client.js";
import type { WdaRunner } from "./wda-runner.js";

// The DeviceDriver for a physical iPhone (#3895), built on WdaRunner/WdaClient
// (WebDriverAgent over usbmuxd) and, optionally, IosSyslog. One-shot actions
// only: live video, clipboard and hardware keys are later slices.

const DEFAULT_SWIPE_MS = 300;

const SUPPORTED: ReadonlySet<DeviceActionName> = new Set([
  "screenshot",
  "tap",
  "swipe",
  "text",
  "button",
  "openurl",
]);

export interface IosPhysicalDriverOptions {
  id: string;
  udid: string;
  label: string | null;
  runner: WdaRunner;
  client: WdaClient;
  syslog?: IosSyslog;
}

export class IosPhysicalDriver implements DeviceDriver {
  readonly platform = "ios" as const;
  readonly id: string;
  readonly udid: string;
  private readonly label: string | null;
  private readonly runner: WdaRunner;
  private readonly client: WdaClient;
  private readonly syslog: IosSyslog | undefined;
  private status: DeviceLiveStatus = "starting";
  private error: string | null = null;
  private alive = false;
  private ready = false;
  private exitFired = false;
  /** Bumped by stop(): a start() still in flight sees it move and backs off. */
  private teardownEpoch = 0;
  private readonly exitListeners = new Set<() => void>();
  /** Screenshot pixels per WDA point; re-measured whenever the PNG width changes (rotation). */
  private scale: number | undefined;
  /** The PNG width `scale` was derived from. */
  private scaleFromWidth: number | undefined;
  /** Why the last measurement failed, so a later tap/swipe can say so. */
  private scaleError: string | undefined;

  constructor(options: IosPhysicalDriverOptions) {
    this.id = options.id;
    this.udid = options.udid;
    this.label = options.label;
    this.runner = options.runner;
    this.client = options.client;
    this.syslog = options.syslog;
    this.runner.onExit(() => this.markExited());
  }

  get isAlive(): boolean {
    return this.alive;
  }

  get hasLiveControl(): boolean {
    return this.alive && this.ready;
  }

  toInfo(): DeviceInfo {
    return {
      id: this.id,
      kind: "physical",
      avdName: null,
      label: this.label,
      status: this.status,
      serial: this.udid,
      error: this.error,
    };
  }

  /** Starts WebDriverAgent (resolves once it answers /status), then the syslog. */
  async start(): Promise<void> {
    const epoch = this.teardownEpoch;
    this.status = "booting";
    this.error = null;
    this.exitFired = false;
    try {
      await this.runner.start(this.udid);
    } catch (err) {
      // A stop() killed the runner mid-start: that is `exited`, not an error.
      if (epoch !== this.teardownEpoch) return;
      this.status = "error";
      this.error = err instanceof Error ? err.message : String(err);
      throw err;
    }
    // A stop() during the start: do not resurrect the device.
    if (epoch !== this.teardownEpoch) return;
    this.alive = true;
    this.ready = true;
    this.status = "streaming";
    this.syslog?.start(this.udid);
  }

  async stop(): Promise<void> {
    this.teardownEpoch++;
    this.alive = false;
    this.ready = false;
    if (this.status !== "error") this.status = "exited";
    this.syslog?.stop();
    await this.runner.stop();
  }

  private markExited(): void {
    this.alive = false;
    this.ready = false;
    this.status = "exited";
    this.syslog?.stop();
    if (this.exitFired) return;
    this.exitFired = true;
    for (const l of [...this.exitListeners]) {
      try {
        l();
      } catch {
        // one listener must not starve the others
      }
    }
  }

  onVideoPacket(_listener: (packet: DeviceVideoPacket) => void): Unsubscribe {
    return () => undefined;
  }

  onExit(listener: () => void): Unsubscribe {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  onClipboard(_listener: (text: string) => void): Unsubscribe {
    return () => undefined;
  }

  async requestKeyframe(): Promise<void> {}

  async input(_message: DeviceInput): Promise<void> {}

  supports(action: DeviceActionName): boolean {
    return SUPPORTED.has(action) || (action === "logcat" && this.syslog !== undefined);
  }

  private unsupported(what: string): DeviceActionError {
    return new DeviceActionError(400, `action "${what}" is not supported on ios devices`);
  }

  async screenshot(): Promise<Uint8Array> {
    const png = await this.client.screenshot();
    const dims = pngDimensions(png);
    if (!dims)
      throw new DeviceActionError(502, "WebDriverAgent returned a screenshot that is not a PNG");
    // Best effort: measuring needs a WDA session, and a capture that already
    // succeeded must not fail because one cannot be created (locked phone,
    // another client holding the single session).
    if (this.scale === undefined || dims.width !== this.scaleFromWidth) {
      this.scale = undefined;
      this.scaleFromWidth = undefined;
      try {
        const size = await this.client.windowSize();
        if (size.width > 0) {
          this.scale = dims.width / size.width;
          this.scaleFromWidth = dims.width;
          this.scaleError = undefined;
        }
      } catch (err) {
        // tap/swipe retry the measurement and report it
        this.scaleError = err instanceof Error ? err.message : String(err);
      }
    }
    return png;
  }

  /** Screenshot pixels per point, measured from a screenshot when none is cached. */
  private async pixelScale(): Promise<number> {
    if (this.scale === undefined) await this.screenshot();
    if (this.scale === undefined || !(this.scale > 0)) {
      throw new DeviceActionError(
        502,
        `cannot measure the screenshot scale; try again${this.scaleError ? ` (${this.scaleError})` : ""}`,
      );
    }
    return this.scale;
  }

  async tap(x: number, y: number): Promise<void> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new DeviceActionError(400, "tap coordinates must be finite numbers");
    }
    const s = await this.pixelScale();
    await this.client.tap(x / s, y / s);
  }

  async swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs = DEFAULT_SWIPE_MS,
  ): Promise<void> {
    if (![x1, y1, x2, y2].every(Number.isFinite)) {
      throw new DeviceActionError(400, "swipe coordinates must be finite numbers");
    }
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new DeviceActionError(400, "swipe durationMs must be a non-negative finite number");
    }
    const s = await this.pixelScale();
    await this.client.drag(x1 / s, y1 / s, x2 / s, y2 / s, durationMs / 1000);
  }

  async text(text: string): Promise<void> {
    await this.client.typeText(text);
  }

  async key(_androidKeyCode: number): Promise<void> {
    throw this.unsupported("key");
  }

  async button(button: DeviceButton): Promise<void> {
    switch (button) {
      case "home":
        return this.client.pressButton("home");
      case "lock":
      case "side":
        return this.client.lock();
      default:
        throw new DeviceActionError(
          400,
          `the "${button}" button is not supported on a physical iPhone`,
        );
    }
  }

  async openUrl(url: string): Promise<void> {
    if (!isOpenableUrl(url)) {
      throw new DeviceActionError(400, "only http(s) URLs can be opened on a device");
    }
    await this.client.openUrl(url);
  }

  async logs(options: { lines?: number; filter?: string }): Promise<string> {
    if (!this.syslog) throw this.unsupported("logcat");
    return this.syslog.tail(options);
  }

  readonly clipboard = {
    get: (): never => {
      throw this.unsupported("clipboard");
    },
    set: async (_text: string, _paste: boolean): Promise<void> => {
      throw this.unsupported("clipboard");
    },
  };
}

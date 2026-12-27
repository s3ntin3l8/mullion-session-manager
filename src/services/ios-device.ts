import type { FastifyInstance } from "fastify";
import type { DeviceDriver, DeviceInfo } from "./device-drivers/types.js";
import { IdbCompanion } from "./device-drivers/idb-companion.js";
import { IosSimulatorDriver } from "./device-drivers/ios-simulator.js";
import { IosPhysicalDriver } from "./device-drivers/ios-physical.js";
import { createIosSyslog } from "./device-drivers/ios-syslog.js";
import { WdaClient } from "./device-drivers/wda-client.js";
import { WdaRunner } from "./device-drivers/wda-runner.js";

/** An iOS driver and the lifecycle of the host processes it uses. */
export interface IosEngine {
  readonly driver: DeviceDriver;
  start(): Promise<void>;
  /** `keepRunning` leaves the device itself up (server shutdown). */
  stop(keepRunning?: boolean): Promise<void>;
}

export interface IosEngineSpec {
  id: string;
  udid: string;
  label: string | null;
}

/** Builds the engine for one iOS device; tests substitute a fake. */
export type IosEngineFactory = (spec: IosEngineSpec) => IosEngine;

/** The real engine: an IosSimulatorDriver with an IdbCompanion of its own. */
export function createIdbIosEngine(executablePath: string): IosEngineFactory {
  return (spec) => {
    const companion = new IdbCompanion({ udid: spec.udid, executablePath });
    const driver = new IosSimulatorDriver({
      id: spec.id,
      udid: spec.udid,
      label: spec.label,
      companion,
    });
    return {
      driver,
      start: () => driver.start(),
      async stop(keepRunning) {
        try {
          await driver.stop(keepRunning);
        } finally {
          // The driver never stops the companion itself; leaving it running
          // would leak a gRPC server per stopped device.
          await companion.stop();
        }
      },
    };
  };
}

export function createPhysicalIosEngine(
  config: Pick<
    FastifyInstance["config"],
    "DEVICE_IOS_WDA_XCTESTRUN" | "DEVICE_IOS_PYMOBILEDEVICE3_PATH"
  >,
): IosEngineFactory {
  return (spec) => {
    const runner = new WdaRunner({ xctestrun: config.DEVICE_IOS_WDA_XCTESTRUN.trim() });
    const client = new WdaClient(() => runner.baseUrl);
    const syslog = createIosSyslog(config);
    const driver = new IosPhysicalDriver({ ...spec, runner, client, syslog: syslog ?? undefined });
    return {
      driver,
      start: () => driver.start(),
      // The driver stops both syslog and the runner, which closes the client's tunnel.
      stop: () => driver.stop(),
    };
  };
}

/** A live iOS device in DeviceManager's registry. Shaped like the
 * parts of the Android `Device` the routes read (`toInfo`, `port`, `isAlive`). */
export class IosDevice {
  readonly platform = "ios" as const;
  /** An iOS device holds no emulator port. */
  readonly port: number | null = null;

  /** Keep concurrent get-or-create calls on the same driver while it starts. */
  private starting = false;

  constructor(private readonly engine: IosEngine) {}

  get kind(): DeviceInfo["kind"] {
    return this.toInfo().kind;
  }

  get driver(): DeviceDriver {
    return this.engine.driver;
  }

  get isAlive(): boolean {
    return this.starting || this.engine.driver.isAlive;
  }

  toInfo(): DeviceInfo {
    return this.engine.driver.toInfo();
  }

  async start(): Promise<void> {
    this.starting = true;
    try {
      await this.engine.start();
    } finally {
      this.starting = false;
    }
  }

  kill(keepRunning?: boolean): Promise<void> {
    return this.engine.stop(keepRunning);
  }
}

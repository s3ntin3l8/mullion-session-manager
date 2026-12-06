import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Lists the physical iPhones `xcrun devicectl` knows about. Nothing calls this
// yet; the "enable physical iPhones" slice does.

export interface PhysicalIphone {
  udid: string;
  name: string;
  model: string;
  osVersion: string;
  /** devicectl's own word for it ("connected", "unavailable", ...). */
  state: string;
}

/** Runs `xcrun <args>` and resolves on a zero exit; rejects otherwise. */
export type XcrunRunner = (args: string[]) => Promise<void>;

export const execXcrun: XcrunRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile("xcrun", args, { timeout: 30_000 }, (err, _stdout, stderr) => {
      if (err) {
        const detail = String(stderr ?? "").trim();
        reject(new Error(detail ? `${err.message}: ${detail}` : err.message));
      } else resolve();
    });
  });

interface DevicectlDevice {
  identifier?: unknown;
  hardwareProperties?: {
    reality?: unknown;
    platform?: unknown;
    udid?: unknown;
    marketingName?: unknown;
    productType?: unknown;
  };
  deviceProperties?: { name?: unknown; osVersionNumber?: unknown };
  connectionProperties?: { tunnelState?: unknown; pairingState?: unknown };
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Turns a devicectl JSON document into the physical iOS phones it lists. */
export function parseDevicectlDevices(doc: unknown): PhysicalIphone[] {
  const devices = (doc as { result?: { devices?: unknown } } | null)?.result?.devices;
  if (!Array.isArray(devices)) return [];
  const out: PhysicalIphone[] = [];
  for (const d of devices as DevicectlDevice[]) {
    const hw = d.hardwareProperties;
    if (hw?.reality !== "physical" || hw.platform !== "iOS") continue;
    const udid = str(hw.udid) || str(d.identifier);
    if (!udid) continue;
    const tunnel = str(d.connectionProperties?.tunnelState);
    out.push({
      udid,
      name: str(d.deviceProperties?.name),
      model: str(hw.marketingName) || str(hw.productType),
      osVersion: str(d.deviceProperties?.osVersionNumber),
      state: tunnel || "unavailable",
    });
  }
  return out;
}

export async function listPhysicalIphones(
  runner: XcrunRunner = execXcrun,
): Promise<PhysicalIphone[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "mullion-devicectl-"));
  try {
    const file = path.join(dir, "devices.json");
    await runner(["devicectl", "list", "devices", "--json-output", file]);
    return parseDevicectlDevices(JSON.parse(await readFile(file, "utf8")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

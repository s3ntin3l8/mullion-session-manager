import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PhysicalIphone } from "../../shared/types.js";
import { listUsbDevices } from "./usbmux.js";
export type { PhysicalIphone } from "../../shared/types.js";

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
  // Newer devicectl builds fold the deprecated blocks above into this one.
  properties?: {
    hardware?: {
      reality?: unknown;
      platform?: unknown;
      udid?: unknown;
      marketingName?: unknown;
      productType?: unknown;
    };
    device?: { name?: unknown };
    software?: { osVersionNumber?: unknown };
    connection?: { state?: unknown; tunnelState?: unknown };
  };
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const REACHABLE = new Set(["connected", "available"]);

/** Turns a devicectl JSON document into the physical iOS phones it lists, one
 * entry per udid (a live entry wins over a stale one devicectl remembers). */
export function parseDevicectlDevices(doc: unknown): PhysicalIphone[] {
  const devices = (doc as { result?: { devices?: unknown } } | null)?.result?.devices;
  if (!Array.isArray(devices)) return [];
  const byUdid = new Map<string, PhysicalIphone>();
  for (const d of devices as DevicectlDevice[]) {
    // Merge per field so no value depends on which block happened to win.
    const hw = { ...d.properties?.hardware, ...d.hardwareProperties };
    // Only "simulated"/"virtual" are excluded; a missing reality is a phone.
    const reality = str(hw?.reality);
    if (reality === "virtual" || reality === "simulated") continue;
    if (hw?.reality !== undefined && reality !== "physical") continue;
    if (hw?.platform !== "iOS") continue;
    const udid = str(hw.udid) || str(d.identifier);
    if (!udid) continue;
    const tunnel =
      str(d.connectionProperties?.tunnelState) ||
      str(d.properties?.connection?.tunnelState) ||
      str(d.properties?.connection?.state);
    const phone: PhysicalIphone = {
      udid,
      name: str(d.deviceProperties?.name) || str(d.properties?.device?.name),
      model: str(hw.marketingName) || str(hw.productType),
      osVersion:
        str(d.deviceProperties?.osVersionNumber) || str(d.properties?.software?.osVersionNumber),
      state: tunnel || "unavailable",
    };
    const prev = byUdid.get(udid);
    if (!prev || (!REACHABLE.has(prev.state) && REACHABLE.has(phone.state))) {
      byUdid.set(udid, phone);
    }
  }
  return [...byUdid.values()];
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

/** devicectl also lists remembered and network devices. Only USB phones can
 * use the WebDriverAgent tunnel. */
export async function listConnectedPhysicalIphones(): Promise<PhysicalIphone[]> {
  const [phones, usbDevices] = await Promise.all([listPhysicalIphones(), listUsbDevices()]);
  const usbUdids = new Map(usbDevices.map((device) => [device.udid.toLowerCase(), device.udid]));
  return phones.flatMap((phone) => {
    const udid = usbUdids.get(phone.udid.toLowerCase());
    return udid ? [{ ...phone, udid }] : [];
  });
}

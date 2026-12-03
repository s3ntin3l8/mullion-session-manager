import type { FastifyInstance } from "fastify";
import type { DeviceInfo, DeviceKind } from "../services/device-manager.js";
import type { DevicePlatform } from "../services/device-drivers/types.js";
import { findActivePhysicalOwner, insertDevice, type DeviceRow } from "../services/device-store.js";

// A device row as the REST layer returns it: the DB row (intent) merged with
// the host's live info. Shared by routes/devices.ts and the QR pairing routes
// (#3745), which both answer with the device a pairing created.
export interface DeviceListItem {
  id: number;
  hostId: string;
  projectId: number | null;
  name: string | null;
  platform: DevicePlatform;
  kind: DeviceKind;
  avdName: string | null;
  serial: string | null;
  /** The iOS Simulator's UDID; null for an Android device. */
  udid: string | null;
  status: "active" | "killed";
  createdAt: string;
  live: DeviceInfo | null;
  /** True when the device's host is an agent that did not answer, so `live`
   * is unknown rather than "not running" (#3200). Absent otherwise. */
  hostUnreachable?: true;
}

export function toListItem(
  row: DeviceRow,
  live: DeviceInfo | undefined,
  hostUnreachable = false,
): DeviceListItem {
  return {
    id: row.id,
    hostId: row.hostId,
    projectId: row.projectId,
    name: row.name,
    platform: row.platform,
    kind: row.kind,
    avdName: row.avdName,
    serial: row.serial,
    udid: row.udid,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    live: live ?? null,
    ...(hostUnreachable ? { hostUnreachable: true as const } : {}),
  };
}

/** The physical-device half of pair-and-connect after the phone is reachable:
 * refuse an address another active row already owns, else insert the row.
 * Synchronous on purpose (better-sqlite3): no `await` between the guard and
 * the insert, so two concurrent pairings of one phone cannot both insert. */
export function claimPhysicalRow(
  app: FastifyInstance,
  connectAddress: string,
  hostId: string,
  name: string | null,
): { row: DeviceRow } | { conflict: string } {
  const existingActive = findActivePhysicalOwner(app, connectAddress, hostId);
  if (existingActive) {
    return {
      conflict: `device ${existingActive.id} is already active for address ${connectAddress}`,
    };
  }
  const row = insertDevice(app, {
    kind: "physical",
    serial: connectAddress,
    avdName: null,
    projectId: null,
    name,
    hostId,
  });
  return { row };
}

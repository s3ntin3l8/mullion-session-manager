import type { FastifyInstance } from "fastify";
import { getDeviceHost, type DeviceHost } from "../services/device-host.js";
import { getDeviceRow, deleteDeviceRow } from "../services/device-store.js";
import { getHostRow, LOCAL_HOST_ID } from "../services/host-registry.js";
import { localQrPairingAvailable } from "../services/device-kinds.js";
import { replyHostUnreachable } from "../services/host-error-reply.js";
import { QrPairingSessions, type QrPairingHostOps } from "../services/device-qr-pairing.js";
import type { QrPairingStartBody } from "../shared/types.js";
import { claimPhysicalRow, toListItem, type DeviceListItem } from "./device-list-item.js";

declare module "fastify" {
  interface FastifyInstance {
    qrPairing: QrPairingSessions<DeviceListItem>;
  }
}

/** The pair-and-connect tail, run against `host` once the phone has paired:
 * claim the row (409-style refusal when another active row owns the address),
 * then start the device. A failed start removes the row, so a retry is not
 * refused by the row this attempt left. */
function hostOps(app: FastifyInstance, host: DeviceHost): QrPairingHostOps<DeviceListItem> {
  return {
    discovered: () => host.discovered(),
    pair: (pairingAddress, password) => host.pair(pairingAddress, password),
    async connect(connectAddress, name) {
      const claim = claimPhysicalRow(app, connectAddress, host.hostId, name);
      if ("conflict" in claim) throw new Error(claim.conflict);
      try {
        const spawned = await host.getOrCreate(claim.row);
        return toListItem(getDeviceRow(app, claim.row.id) ?? claim.row, spawned.info);
      } catch (err) {
        deleteDeviceRow(app, claim.row.id);
        throw err;
      }
    },
  };
}

// QR pairing sessions (#3745); the session logic is services/device-qr-pairing.ts.
// Same host targeting as pair-and-connect: `hostId` pairs through an agent's
// adb server and reads that agent's mDNS snapshot. Full-scope only through the
// control socket (control-socket-ops-devices.ts), like every other pairing op.
export async function devicesQrPairingRoute(app: FastifyInstance): Promise<void> {
  app.decorate("qrPairing", new QrPairingSessions<DeviceListItem>());
  app.addHook("onClose", async () => app.qrPairing.closeAll());

  app.post<{ Body: QrPairingStartBody }>("/api/devices/qr-pairing", async (request, reply) => {
    const requested = request.body?.hostId;
    const hostId = requested === undefined || requested === "" ? LOCAL_HOST_ID : requested;
    if (hostId !== LOCAL_HOST_ID && !getHostRow(app, hostId)) {
      return reply.badRequest(`Unknown host ${hostId}`);
    }
    const host = getDeviceHost(app, hostId);
    if (host.isLocal) {
      // The demo has no device panel; it shows a code no phone can match, so
      // the QR tab can be seen (visual/scenes.json's devices-pair-qr).
      if (!localQrPairingAvailable(app) && !app.config.MULLION_DEMO) {
        return reply.badRequest(
          "QR pairing needs the device panel and phone discovery on this host (DEVICE_DISCOVERY_ENABLED, or Settings → Devices → Find phones on the network). Use the pairing code instead.",
        );
      }
      // The scanner itself was started at boot (plugins/device.ts):
      // localQrPairingAvailable() requires it, so nothing to start here.
    } else {
      try {
        const support = await host.kinds();
        if (!support?.qrPairing) {
          return reply.badRequest(
            `Host ${hostId} cannot pair by QR code: its phone discovery is off, or its agent needs an update. Use the pairing code instead.`,
          );
        }
      } catch (err) {
        return replyHostUnreachable(reply, hostId, err, "checking the host's devices");
      }
    }
    try {
      reply.code(201);
      return app.qrPairing.start(hostOps(app, host));
    } catch (err) {
      // 409, not 429: the dashboard reads a 429 as rate limiting and backs off.
      return reply.conflict(err instanceof Error ? err.message : String(err));
    }
  });

  app.get<{ Params: { sessionId: string } }>(
    "/api/devices/qr-pairing/:sessionId",
    async (request, reply) => {
      const status = app.qrPairing.status(request.params.sessionId);
      // Unknown or long finished: the dashboard reads this as expired.
      if (!status) return reply.notFound("QR pairing session not found");
      return status;
    },
  );

  app.delete<{ Params: { sessionId: string } }>(
    "/api/devices/qr-pairing/:sessionId",
    async (request, reply) => {
      if (!app.qrPairing.cancel(request.params.sessionId)) {
        return reply.notFound("QR pairing session not found");
      }
      return reply.code(204).send();
    },
  );
}

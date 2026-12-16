/**
 * Device ops from the control-socket `OPS` table (move-only slice, issue #3889).
 */
import type { OpSpec } from "./control-socket-core.js";
import { injectAndShape, json, jsonHeaders, routeOp, unscoped } from "./control-socket-core.js";
import { enc } from "./control-socket-support.js";
import { onField } from "./control-socket-ops-support.js";

export const deviceOps: Record<string, OpSpec> = {
  // Unlike browser.action/browser.bindings above, a device has no "belongs
  // to this session" relationship to resolve — resolveTargetSessionId's
  // whole point is pinning a session-scoped connection to ITS OWN session,
  // and there is no analogous "this session's own device." So `deviceId` is
  // always explicit, at either scope, and a session-scoped connection is
  // NOT restricted to any particular device — a deliberate choice, not an
  // oversight: closing the agent-facing "verify my own UI change" loop
  // (the whole point of exposing this at session scope at all) requires
  // acting on whichever device the agent is actually driving, which this
  // socket has no way to know in advance the way it does for "my own
  // session." Devices are a much lower blast-radius resource than the SSH
  // agent traffic resolveTargetSessionId's pinning exists to protect
  // (worst case here: an unrelated tap/screenshot, not a credential). Still
  // reached via injectAndShape directly, never injectRoute, per this file's
  // own structural rule for any op listing "session" in scopes.
  "device.action": routeOp(
    ["full", "session"],
    onField("deviceId", (id, { body }) => {
      const { deviceId: _deviceId, ...actionBody } = body ?? {};
      return { method: "POST", url: `/api/devices/${enc(id)}/action`, payload: json(actionBody) };
    }),
  ),
  "device.list": routeOp(
    ["full", "session"],
    unscoped(() => ({ method: "GET", url: "/api/devices" })),
  ),
  // Same "explicit deviceId, no pinning" posture as device.action above.
  "device.get": routeOp(
    ["full", "session"],
    onField("deviceId", (id) => ({ method: "GET", url: `/api/devices/${enc(id)}` })),
  ),
  "device.create": {
    scopes: ["full", "session"],
    handler: async ({ app, conn, body, reply }) => {
      // Hermes review on this PR: `kind: "physical"` (routed to
      // wireless.connect() with `serial: address`, device-manager.ts's
      // connectPhysical()) is NOT the same blast radius as the emulator
      // path below it — it makes the host's adb server dial an ARBITRARY
      // network address a session-scoped caller supplies, an outbound-dial/
      // internal-network-probe primitive the emulator branch never had, and
      // then that same session-scope connection can drive it via the
      // already-session-scope device.action ops. That is exactly the
      // "bigger blast radius" reasoning device.pair (below) is gated
      // full-scope-only for, so the same gate applies here — checked
      // inline, not via injectRoute, since (per this file's own structural
      // rule for any op listing "session" in scopes) only the EMULATOR
      // half of this op may still go through injectAndShape directly for a
      // session-scoped caller.
      if ((body as { kind?: string } | undefined)?.kind === "physical" && conn.scope !== "full") {
        reply({ ok: false, status: 403, error: "this operation requires full-scope credentials" });
        return;
      }
      reply(
        await injectAndShape(app, {
          method: "POST",
          url: "/api/devices",
          headers: jsonHeaders(app),
          payload: JSON.stringify(body ?? {}),
        }),
      );
    },
  },
  // Deliberately `["full"]` ONLY — unlike every other device.* op above,
  // which mirrors device.action's "worst case: an unrelated tap/screenshot,
  // not a credential" reasoning (see that op's own comment), pairing
  // authorizes the HOST's adb server to trust a new piece of hardware.
  // That's a materially bigger blast radius than driving a device Mullion
  // already manages, so it doesn't get the session-scope carve-out the rest
  // of this family does.
  "device.pair": routeOp(["full"], ({ body }) => ({
    method: "POST",
    url: "/api/devices/pair",
    payload: json(body),
  })),
  // Same "full-only because it dials an arbitrary address" reasoning as
  // device.pair above. Accepts either a `discoveryId` (from
  // device.discovered) or a manual `pairingAddress`+`connectAddress` pair.
  "device.pair-and-connect": routeOp(["full"], ({ body }) => ({
    method: "POST",
    url: "/api/devices/pair-and-connect",
    payload: json(body),
  })),
  // QR pairing (#3745): start a session (its answer carries the code, a
  // credential), read its state, cancel it. Full-only for the same reason as
  // device.pair: a scanned code makes the host's adb server trust a phone.
  "device.qr-pairing.start": routeOp(["full"], ({ body }) => ({
    method: "POST",
    url: "/api/devices/qr-pairing",
    payload: json(body),
  })),
  "device.qr-pairing.status": routeOp(["full"], ({ body }) => ({
    method: "GET",
    url: `/api/devices/qr-pairing/${encodeURIComponent(String((body as { sessionId?: unknown } | undefined)?.sessionId ?? ""))}`,
  })),
  "device.qr-pairing.cancel": routeOp(["full"], ({ body }) => ({
    method: "DELETE",
    url: `/api/devices/qr-pairing/${encodeURIComponent(String((body as { sessionId?: unknown } | undefined)?.sessionId ?? ""))}`,
  })),
  // Read-only mDNS snapshot. Cheap (in-memory cache), no network side
  // effects, no scope concerns beyond the rest of the device.list family.
  "device.discovered": routeOp(
    ["full", "session"],
    // `hostId` (optional) lists the nearby phones of an agent host instead of
    // the primary's; the route answers 400/503 for an unknown/outdated/
    // unreachable host, which injectAndShape passes through.
    unscoped(({ body }) => {
      const hostId = (body as { hostId?: unknown } | undefined)?.hostId;
      return {
        method: "GET",
        url:
          typeof hostId === "string" && hostId.length > 0
            ? `/api/devices/discovered?hostId=${enc(hostId)}`
            : "/api/devices/discovered",
      };
    }),
  ),
  // Keeps its historical name (and its documented meaning — "flips the row
  // to `killed` and tears down the live process/scope") even though the
  // `mullion device stop` verb now maps here rather than to DELETE: stop is
  // reversible, the row survives, and `device.delete` below is the
  // irreversible one. Renaming the op would break every raw-socket caller
  // of a published API for no behavioural gain.
  "device.terminate": routeOp(
    ["full", "session"],
    onField("deviceId", (id) => ({ method: "POST", url: `/api/devices/${enc(id)}/stop` })),
  ),
  // Start is the mirror of terminate above and equally reversible, so it
  // gets the same full+session reachability — an agent that can stop a
  // device can start one again.
  "device.start": routeOp(
    ["full", "session"],
    onField("deviceId", (id) => ({ method: "POST", url: `/api/devices/${enc(id)}/start` })),
  ),
  // Full scope only, on the same "bigger blast radius than driving a device
  // Mullion already manages" reasoning as device.pair and (for the same
  // destroy-something-permanently shape) sessions.kill/previews.delete:
  // this drops the row and the id that identifies its systemd scope, with
  // no undo. A session-scoped caller can still start/stop the device.
  "device.delete": routeOp(
    ["full"],
    onField("deviceId", (id) => ({ method: "DELETE", url: `/api/devices/${enc(id)}` })),
  ),
};

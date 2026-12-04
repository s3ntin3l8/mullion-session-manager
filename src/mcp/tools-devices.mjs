// The MCP tools for Mullion-managed Android devices: listing, driving and their
// lifecycle (use_device itself lives in device-use.mjs). Split out of tools.mjs
// (issue #3689); the registry (TOOLS) stays there.

import { CONFIRM_NOTE, confirmDeleteDevice } from "./confirm.mjs";
import { useDevice } from "./device-use.mjs";

// device.* ops (control-socket.ts) are reachable at session scope with no
// full-scope requirement — unlike list_projects (tools-projects.mjs), these
// work from inside a normal agent session, closing the "verify your own UI
// change" loop the whole device panel feature exists for. `deviceId` is
// always required (see control-socket.ts's own comment on why there's no
// "omit it, target your own" default the way get_scrollback has).
// `delete_device` is the one exception (full scope only, irreversibly drops
// the row) — see its own definition below.
const listDevices = {
  name: "list_devices",
  description:
    "List Mullion-managed Android devices (emulators/physical, see the device panel), " +
    "with each device's DB row and live status merged.",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    return JSON.stringify(await client.listDevices());
  },
};

const deviceAction = { ...useDevice, name: "device_action" };

// Lifecycle trio, one shared `deviceId` schema for the lot. `start`/`stop`
// inherit the session-scope reachability the block above argues for (both
// reversible — a stop leaves the row, a start is its own inverse);
// `delete_device` is the exception that keeps proving the rule, its op is
// full-scope only, same blast-radius reasoning as device.pair.
const deviceIdProperty = { type: "string", description: "The device's row id, from list_devices." };

const startDevice = {
  name: "start_device",
  description:
    "Start a Mullion-managed Android device (spawn the emulator, reconnect the phone, or " +
    "resume a scope that survived a restart) and flip its row back to active. No-op-ish when " +
    "it is already running. Use list_devices to find a deviceId first.",
  inputSchema: {
    type: "object",
    required: ["deviceId"],
    properties: { deviceId: deviceIdProperty },
  },
  async handler(args, client) {
    const { deviceId } = args ?? {};
    if (!deviceId) throw new Error("deviceId is required");
    return JSON.stringify(await client.startDevice(deviceId));
  },
};

const stopDevice = {
  name: "stop_device",
  description:
    "Stop a Mullion-managed Android device's stream/process, leaving its row in place so it " +
    "can be started again. Unlike delete_device this is reversible. Use list_devices to find " +
    "a deviceId first.",
  inputSchema: {
    type: "object",
    required: ["deviceId"],
    properties: { deviceId: deviceIdProperty },
  },
  async handler(args, client) {
    const { deviceId } = args ?? {};
    if (!deviceId) throw new Error("deviceId is required");
    return JSON.stringify(await client.terminateDevice(deviceId));
  },
};

const deleteDevice = {
  name: "delete_device",
  description:
    "IRREVERSIBLY remove a Mullion-managed Android device's row after tearing it down — the " +
    "device disappears from every list. Prefer stop_device when the device may come back. " +
    "Full-scope only; use list_devices to find a deviceId first." +
    CONFIRM_NOTE,
  inputSchema: {
    type: "object",
    required: ["deviceId"],
    properties: { deviceId: deviceIdProperty },
  },
  async handler(args, client, ctx) {
    const { deviceId } = args ?? {};
    if (!deviceId) throw new Error("deviceId is required");
    await confirmDeleteDevice(ctx, client, deviceId);
    return JSON.stringify(await client.deleteDevice(deviceId));
  },
};

export { listDevices, deviceAction, startDevice, stopDevice, deleteDevice };

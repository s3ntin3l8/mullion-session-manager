// core-device.mjs — the device command family — pairing, and the per-action verbs.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { createDevicePairCommands } from "./device-pair-commands.mjs";
import { CliUsageError, requireOne } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";

// `mullion device <verb> <id> ...` — every action verb takes the device's
// numeric row id (from `device list`) as its first positional arg,
// unconditionally. No implicit "default device"/ANDROID_SERIAL fallback in
// this layer (v1 scope trim, tracked as a follow-up) — with more than one
// device attached, an implicit default is exactly the kind of silent
// ambiguity this CLI's own `requireOne`-everywhere convention avoids
// elsewhere (see sessionCommands' own explicit-id verbs in core-session.mjs).
const DEVICE_BUTTON_VALUES = ["home", "lock", "side", "siri"];
const formatDeviceRow = (d) =>
  d && typeof d === "object"
    ? { ...d, platform: d.platform ?? "android", udid: d.udid ?? null }
    : d;
async function runDeviceLogcat(client, args) {
  const { flags } = extractFlags(args.slice(1), { lines: "number", filter: "string" });
  const body = { deviceId: requireOne(args, "device id"), action: "logcat" };
  if (flags.lines !== undefined) body.lines = flags.lines;
  if (flags.filter !== undefined) body.filter = flags.filter;
  const result = await client.request("device.action", body);
  return { json: result, text: result.logcat };
}

const devicePairCommands = createDevicePairCommands({ extractFlags, requireOne, CliUsageError });
const deviceCommands = {
  async list(client) {
    const result = await client.request("device.list", {});
    return { json: Array.isArray(result) ? result.map(formatDeviceRow) : result };
  },
  async get(client, args) {
    const res = await client.request("device.get", { deviceId: requireOne(args, "device id") });
    return { json: formatDeviceRow(res) };
  },
  async create(client, args) {
    const avdName = requireOne(args, "avd name");
    if (avdName.startsWith("--")) {
      const flagName = avdName.slice(2).split("=")[0];
      if (flagName === "project" || flagName === "name") {
        throw new CliUsageError(
          `avd name is required (put <avd-name> before --${flagName}): expected \`mullion device create <avd-name> [--project <id>] [--name <label>]\`.`,
        );
      }
      throw new CliUsageError(
        `Unexpected flag "${avdName}": expected \`mullion device create <avd-name> [--project <id>] [--name <label>]\`. For iOS simulators, use POST /api/devices (or control-socket \`device.create\`) with \`{ platform: "ios", udid: "<udid>" }\`.`,
      );
    }
    const { flags } = extractFlags(args.slice(1), { project: "string", name: "string" });
    const body = { avdName };
    if (flags.project !== undefined) body.projectId = flags.project;
    if (flags.name !== undefined) body.name = flags.name;
    return { json: await client.request("device.create", body) };
  },
  ...devicePairCommands,
  // Registers a physical device row and connects to it — the `kind:
  // "physical"` counterpart to `create` above. Requires a prior `pair`
  // against this phone (or any address already in the host adb server's
  // keystore); this alone does not authorize anything new.
  async connect(client, args) {
    const address = requireOne(args, "device address (host:port)");
    const { flags } = extractFlags(args.slice(1), { project: "string", name: "string" });
    const body = { kind: "physical", address };
    if (flags.project !== undefined) body.projectId = flags.project;
    if (flags.name !== undefined) body.name = flags.name;
    return { json: await client.request("device.create", body) };
  },
  async start(client, args) {
    const deviceId = requireOne(args, "device id");
    return { json: await client.request("device.start", { deviceId }) };
  },
  async stop(client, args) {
    const deviceId = requireOne(args, "device id");
    return { json: await client.request("device.terminate", { deviceId }) };
  },
  // Irreversible — drops the row itself (stop only flips it to "killed").
  // Full scope only, like the sessions.kill verb's underlying op.
  async delete(client, args) {
    const deviceId = requireOne(args, "device id");
    return { json: await client.request("device.delete", { deviceId }) };
  },
  async screenshot(client, args) {
    const deviceId = requireOne(args, "device id");
    const { flags: cliFlags } = extractFlags(args.slice(1), { out: "string" });
    const result = await client.request("device.action", { deviceId, action: "screenshot" });
    return { screenshot: result.screenshot, outPath: cliFlags.out, json: result };
  },
  async tap(client, args) {
    const deviceId = requireOne(args, "device id");
    const [x, y] = args.slice(1);
    if (x === undefined || y === undefined) throw new CliUsageError("x and y are required");
    return {
      json: await client.request("device.action", {
        deviceId,
        action: "tap",
        x: Number(x),
        y: Number(y),
      }),
    };
  },
  async swipe(client, args) {
    const deviceId = requireOne(args, "device id");
    const [x1, y1, x2, y2, durationMs] = args.slice(1);
    if ([x1, y1, x2, y2].some((v) => v === undefined)) {
      throw new CliUsageError("x1 y1 x2 y2 are required");
    }
    const body = {
      deviceId,
      action: "swipe",
      x1: Number(x1),
      y1: Number(y1),
      x2: Number(x2),
      y2: Number(y2),
    };
    if (durationMs !== undefined) body.durationMs = Number(durationMs);
    return { json: await client.request("device.action", body) };
  },
  async text(client, args) {
    const deviceId = requireOne(args, "device id");
    const text = args.slice(1).join(" ");
    if (text.length === 0) throw new CliUsageError("text is required");
    return { json: await client.request("device.action", { deviceId, action: "text", text }) };
  },
  async key(client, args) {
    const deviceId = requireOne(args, "device id");
    const androidKeyCode = args[1];
    if (androidKeyCode === undefined) throw new CliUsageError("androidKeyCode is required");
    return {
      json: await client.request("device.action", {
        deviceId,
        action: "key",
        androidKeyCode: Number(androidKeyCode),
      }),
    };
  },
  async button(client, args) {
    const deviceId = requireOne(args, "device id");
    const button = args[1];
    if (button === undefined)
      throw new CliUsageError(`button is required (${DEVICE_BUTTON_VALUES.join("|")})`);
    if (!DEVICE_BUTTON_VALUES.includes(button))
      throw new CliUsageError(`button must be one of: ${DEVICE_BUTTON_VALUES.join(", ")}`);
    return { json: await client.request("device.action", { deviceId, action: "button", button }) };
  },
  // Opens an http(s) URL in the device's browser (iOS Simulator or Android).
  async openurl(client, args) {
    const deviceId = requireOne(args, "device id");
    const url = args[1];
    if (url === undefined) throw new CliUsageError("url is required");
    return { json: await client.request("device.action", { deviceId, action: "openurl", url }) };
  },
  logcat: runDeviceLogcat,
  logs: runDeviceLogcat,
  // Unlike every other verb here, `clipboard` itself takes a sub-verb
  // (`get`/`set`) as its own first positional arg, with the device id
  // second — the REST/socket `action: "clipboard"` body's own `op` field
  // (routes/devices.ts) needs exactly one of the two, so this mirrors that
  // shape rather than splitting into two top-level CLI verbs.
  async clipboard(client, args) {
    const [op, deviceId, ...rest] = args;
    if (op !== "get" && op !== "set") {
      throw new CliUsageError("clipboard sub-command must be 'get' or 'set'");
    }
    if (deviceId === undefined) throw new CliUsageError("device id is required");
    if (op === "get") {
      const result = await client.request("device.action", {
        deviceId,
        action: "clipboard",
        op: "get",
      });
      // Same "{json, text}" convention as `logcat` above — printing the raw
      // cached text lets `mullion device clipboard get <id>` pipe cleanly,
      // rather than forcing every caller through --json + a jq extraction.
      // No cached value yet (nothing copied/set this session) prints as an
      // empty line rather than the literal string "null".
      return { json: result, text: result.text ?? "" };
    }
    const { flags, rest: textArgs } = extractFlags(rest, { paste: "boolean" });
    const text = textArgs.join(" ");
    if (text.length === 0) throw new CliUsageError("text is required");
    const body = { deviceId, action: "clipboard", op: "set", text };
    if (flags.paste !== undefined) body.paste = flags.paste;
    return { json: await client.request("device.action", body) };
  },
};

export { deviceCommands };

import net from "node:net";

// A client for the usbmuxd unix socket (plist protocol): list the attached
// iPhones and open a raw TCP-like tunnel to a port on one of them. Nothing
// here is wired into DeviceManager yet; the WDA runner is the consumer.

const DEFAULT_SOCKET = "/var/run/usbmuxd";
const HEADER_BYTES = 16;
const PROTOCOL_VERSION = 1;
const MESSAGE_TYPE_PLIST = 8;
const REPLY_TIMEOUT_MS = 10_000;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

export interface UsbDevice {
  udid: string;
  productId: number;
  connection: "USB" | "Network";
}

export interface UsbmuxOptions {
  /** Overrides the socket path (default /var/run/usbmuxd); tests inject a temp one. */
  socketPath?: string;
}

export interface ListUsbDevicesOptions extends UsbmuxOptions {
  /** Include Wi-Fi (network) devices. USB only by default. */
  includeNetwork?: boolean;
}

export function usbmuxSocketPath(override?: string): string {
  return override ?? DEFAULT_SOCKET;
}

// ---- minimal XML plist ----------------------------------------------------

type PlistValue = string | number | boolean | Buffer | PlistValue[] | { [key: string]: PlistValue };

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unescapeXml = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

function plistNode(value: PlistValue): string {
  if (typeof value === "string") return `<string>${escapeXml(value)}</string>`;
  if (typeof value === "number") return `<integer>${value}</integer>`;
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
  if (Buffer.isBuffer(value)) return `<data>${value.toString("base64")}</data>`;
  if (Array.isArray(value)) return `<array>${value.map(plistNode).join("")}</array>`;
  const body = Object.entries(value)
    .map(([k, v]) => `<key>${escapeXml(k)}</key>${plistNode(v)}`)
    .join("");
  return `<dict>${body}</dict>`;
}

export function encodePlist(value: { [key: string]: PlistValue }): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    `<plist version="1.0">${plistNode(value)}</plist>`
  );
}

const TOKEN = /<(\/?)([a-zA-Z]+)(?:\s+[^>/]*)?\s*(\/?)>|([^<]+)/g;

/** Parses the XML plist subset usbmuxd speaks (dict, array, string, integer,
 * real, true, false, data). Throws on anything malformed. */
export function decodePlist(xml: string): PlistValue {
  const body = xml.replace(/<\?xml[^>]*\?>/, "").replace(/<!DOCTYPE[^>]*>/, "");
  const tokens: { open?: string; close?: string; self?: string; text?: string }[] = [];
  for (const m of body.matchAll(TOKEN)) {
    if (m[4] !== undefined) {
      if (m[4].trim() !== "") tokens.push({ text: m[4] });
    } else if (m[3]) tokens.push({ self: m[2] });
    else if (m[1]) tokens.push({ close: m[2] });
    else tokens.push({ open: m[2] });
  }
  let pos = 0;
  const fail = (msg: string): never => {
    throw new Error(`malformed plist: ${msg}`);
  };
  const readText = (tag: string): string => {
    let text = "";
    if (tokens[pos]?.text !== undefined) text = tokens[pos++].text as string;
    if (tokens[pos++]?.close !== tag) fail(`unterminated <${tag}>`);
    return unescapeXml(text);
  };
  const readValue = (): PlistValue => {
    const t = tokens[pos++];
    if (!t) return fail("unexpected end");
    if (t.self === "true") return true;
    if (t.self === "false") return false;
    if (t.self === "dict") return {};
    if (t.self === "array") return [];
    if (t.self === "string") return "";
    if (t.self === "data") return Buffer.alloc(0);
    switch (t.open) {
      case "string":
        return readText("string");
      case "integer":
        return Number(readText("integer"));
      case "real":
        return Number(readText("real"));
      case "date":
        return readText("date");
      case "data":
        return Buffer.from(readText("data").replace(/\s+/g, ""), "base64");
      case "array": {
        const out: PlistValue[] = [];
        while (tokens[pos] && tokens[pos].close !== "array") out.push(readValue());
        pos++;
        return out;
      }
      case "dict": {
        const out: { [key: string]: PlistValue } = {};
        while (tokens[pos] && tokens[pos].close !== "dict") {
          if (tokens[pos++].open !== "key") fail("expected <key>");
          const key = readText("key");
          out[key] = readValue();
        }
        pos++;
        return out;
      }
      default:
        return fail(`unsupported element ${t.open ?? t.close ?? t.self ?? "text"}`);
    }
  };
  if (tokens[0]?.open !== "plist") fail("missing <plist>");
  pos = 1;
  return readValue();
}

// ---- framing --------------------------------------------------------------

let nextTag = 1;

function frame(message: { [key: string]: PlistValue }): Buffer {
  const payload = Buffer.from(encodePlist(message), "utf8");
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(HEADER_BYTES + payload.length, 0);
  header.writeUInt32LE(PROTOCOL_VERSION, 4);
  header.writeUInt32LE(MESSAGE_TYPE_PLIST, 8);
  header.writeUInt32LE(nextTag++ >>> 0, 12);
  return Buffer.concat([header, payload]);
}

function connectSocket(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const onError = (err: NodeJS.ErrnoException) => {
      socket.destroy();
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
        reject(
          new Error(
            `usbmuxd is not running (cannot reach ${socketPath}: ${err.code}). ` +
              "Connect an iPhone over USB, or start usbmuxd on the host.",
          ),
        );
      } else reject(new Error(`usbmuxd socket ${socketPath}: ${err.message}`));
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.off("error", onError);
      resolve(socket);
    });
  });
}

/** Sends one request and reads exactly one reply frame. Bytes that arrive
 * after the reply (a tunnel's first data) are pushed back onto the socket. */
function request(
  socket: net.Socket,
  message: { [key: string]: PlistValue },
): Promise<{ [key: string]: PlistValue }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(
      () => done(new Error("usbmuxd did not reply in time")),
      REPLY_TIMEOUT_MS,
    );
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("readable", onReadable);
      socket.off("error", onErr);
      socket.off("close", onClose);
    };
    const done = (err: Error | null, reply?: { [key: string]: PlistValue }, rest?: Buffer) => {
      cleanup();
      if (err) return reject(err);
      // The socket was never put in flowing mode, so the leftover stays in the
      // stream's buffer until the consumer attaches a listener or reads.
      if (rest && rest.length > 0) socket.unshift(rest);
      resolve(reply as { [key: string]: PlistValue });
    };
    const onErr = (err: Error) => done(new Error(`usbmuxd socket error: ${err.message}`));
    const onClose = () => done(new Error("usbmuxd closed the connection before replying"));
    const onReadable = () => {
      let chunk: Buffer | null;
      while ((chunk = socket.read() as Buffer | null) !== null) buf = Buffer.concat([buf, chunk]);
      if (buf.length < HEADER_BYTES) return;
      const length = buf.readUInt32LE(0);
      if (length < HEADER_BYTES || length > MAX_REPLY_BYTES) {
        return done(new Error(`usbmuxd sent an invalid frame length ${length}`));
      }
      if (buf.length < length) return;
      try {
        const decoded = decodePlist(buf.subarray(HEADER_BYTES, length).toString("utf8"));
        if (typeof decoded !== "object" || Array.isArray(decoded) || Buffer.isBuffer(decoded)) {
          throw new Error("reply is not a dictionary");
        }
        done(null, decoded, buf.subarray(length));
      } catch (err) {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    };
    socket.on("readable", onReadable);
    socket.once("error", onErr);
    socket.once("close", onClose);
    socket.write(frame(message));
  });
}

const CLIENT = { ClientVersionString: "mullion", ProgName: "mullion" };

interface RawDevice extends UsbDevice {
  deviceId: number;
}

async function listRaw(options: ListUsbDevicesOptions): Promise<RawDevice[]> {
  const socket = await connectSocket(usbmuxSocketPath(options.socketPath));
  try {
    const reply = await request(socket, { MessageType: "ListDevices", ...CLIENT });
    const list = reply.DeviceList;
    if (!Array.isArray(list)) throw new Error("usbmuxd ListDevices reply has no DeviceList");
    const out: RawDevice[] = [];
    for (const entry of list) {
      if (typeof entry !== "object" || Array.isArray(entry) || Buffer.isBuffer(entry)) continue;
      const props = entry.Properties;
      if (typeof props !== "object" || Array.isArray(props) || Buffer.isBuffer(props)) continue;
      const udid = props.SerialNumber;
      if (typeof udid !== "string" || udid === "") continue;
      const connection = props.ConnectionType === "Network" ? "Network" : "USB";
      if (connection === "Network" && !options.includeNetwork) continue;
      const deviceId = typeof entry.DeviceID === "number" ? entry.DeviceID : props.DeviceID;
      if (typeof deviceId !== "number") continue;
      out.push({
        udid,
        productId: typeof props.ProductID === "number" ? props.ProductID : 0,
        connection,
        deviceId,
      });
    }
    return out;
  } finally {
    socket.destroy();
  }
}

/** The devices usbmuxd currently sees (USB only unless `includeNetwork`). */
export async function listUsbDevices(options: ListUsbDevicesOptions = {}): Promise<UsbDevice[]> {
  return (await listRaw(options)).map(({ udid, productId, connection }) => ({
    udid,
    productId,
    connection,
  }));
}

/** Opens a tunnel to `port` on the device. Resolves with the raw socket once
 * usbmuxd answers `Number: 0`; any other code rejects (3 = the device refused
 * the port). */
export async function connectToDevicePort(
  udid: string,
  port: number,
  options: UsbmuxOptions = {},
): Promise<net.Socket> {
  const device = (await listRaw(options)).find((d) => d.udid === udid && d.connection === "USB");
  if (!device) throw new Error(`usbmuxd has no USB device matching udid ${udid}`);
  const socket = await connectSocket(usbmuxSocketPath(options.socketPath));
  try {
    const reply = await request(socket, {
      MessageType: "Connect",
      DeviceID: device.deviceId,
      // The port travels in network byte order.
      PortNumber: ((port & 0xff) << 8) | ((port >> 8) & 0xff),
      ...CLIENT,
    });
    const code = reply.Number;
    if (code !== 0) {
      const hint = code === 3 ? " (the device refused the port)" : "";
      throw new Error(`usbmuxd Connect to port ${port} failed with code ${String(code)}${hint}`);
    }
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

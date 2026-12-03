// A physical device's adb TCP address, as both the one-time pairing address
// (`adb pair <host:port>`) and the ongoing connect address (`adb connect
// <host:port>`) — Android shows a DIFFERENT port for each, but both are the
// same "host:port" shape. Validated as an allowlist, not shell-escaped:
// DeviceManager.pair()/getOrCreate() pass this straight into
// AdbServerClient.wireless.pair()/connect(), which builds an adb SERVICE
// STRING (`host:pair:<password>:<address>`), not a shell command — a stray
// `:` or newline here corrupts that framing, so shellQuoteArg (in
// services/device-drivers/android.ts, used only for the on-device `adb shell`
// actions) is the wrong tool for this input.
const DEVICE_ADDRESS_PATTERN = /^([A-Za-z0-9.-]+):(\d{1,5})$/;

export function isValidDeviceAddress(address: unknown): address is string {
  if (typeof address !== "string") return false;
  const match = DEVICE_ADDRESS_PATTERN.exec(address);
  if (!match) return false;
  const port = Number(match[2]);
  return port >= 1 && port <= 65535;
}

// The 6-digit code Android's Wireless debugging screen shows during
// pairing.
const PAIRING_CODE_PATTERN = /^\d{6}$/;

export function isValidPairingCode(code: unknown): code is string {
  return typeof code === "string" && PAIRING_CODE_PATTERN.test(code);
}

// The password a QR pairing session puts in its code (#3745): 10 letters and
// digits. Never a `:` — `adb pair` frames it into `host:pair:<code>:<address>`.
const QR_PAIRING_PASSWORD_PATTERN = /^[A-Za-z0-9]{10}$/;

export function isValidQrPairingPassword(password: unknown): password is string {
  return typeof password === "string" && QR_PAIRING_PASSWORD_PATTERN.test(password);
}

/** What an agent's `/internal/devices/pair` accepts: the 6-digit code a person
 * types, or a QR session's password (the primary pairs an agent's phone with
 * either). The public routes keep taking only the 6-digit code. */
export function isValidPairingSecret(secret: unknown): secret is string {
  return isValidPairingCode(secret) || isValidQrPairingPassword(secret);
}

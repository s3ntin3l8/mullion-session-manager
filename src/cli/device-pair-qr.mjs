/**
 * `mullion device pair-qr [--host <hostId>]` (#3745): shows a QR code in the
 * terminal and waits for a phone to scan it from Wireless debugging → Pair
 * device with QR code. The server makes the code (POST /api/devices/qr-pairing
 * through the `device.qr-pairing.*` ops) and pairs and connects the phone;
 * this only draws it and polls. Ctrl-C cancels the session.
 */

const POLL_MS = 1000;
// 4 modules, as the QR spec asks (and the dashboard draws).
const QUIET_ZONE = 4;
const FINAL = new Set(["connected", "failed", "expired"]);

// Explicit colours, so the code scans on a dark terminal and a light one
// alike: dark modules black, light modules (and the quiet zone) white.
const FG = { dark: "30", light: "97" };
const BG = { dark: "40", light: "107" };

/**
 * The matrix (rows of "1"/"0") as text, two module rows per line with "▀":
 * the upper half takes the foreground colour, the lower half the background.
 */
export function renderQrHalfBlocks(matrix) {
  const size = matrix.length;
  const full = size + QUIET_ZONE * 2;
  const dark = (r, c) => {
    const rr = r - QUIET_ZONE;
    const cc = c - QUIET_ZONE;
    return rr >= 0 && rr < size && cc >= 0 && cc < size && matrix[rr][cc] === "1";
  };
  const lines = [];
  for (let r = 0; r < full; r += 2) {
    let line = "";
    for (let c = 0; c < full; c++) {
      const top = dark(r, c) ? "dark" : "light";
      const bottom = r + 1 < full && dark(r + 1, c) ? "dark" : "light";
      line += `\x1b[${FG[top]};${BG[bottom]}m▀`;
    }
    lines.push(`${line}\x1b[0m`);
  }
  return lines.join("\n");
}

function describe(status) {
  if (status.state === "connected") {
    const id = status.device?.id;
    const name = status.deviceName ?? status.device?.name ?? "the phone";
    return `Paired and connected ${name}${id !== undefined ? ` (device ${id})` : ""}.`;
  }
  if (status.state === "expired") return "The code expired before a phone scanned it.";
  return `Pairing failed: ${status.error ?? "unknown error"}`;
}

export function createDevicePairQrCommand({ extractFlags, CliUsageError, sleep }) {
  const wait = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  return async function pairQr(client, args, opts, io) {
    const { flags, rest } = extractFlags(args, { host: "string" });
    if (rest.length > 0) throw new CliUsageError("usage: mullion device pair-qr [--host <hostId>]");
    const body = {};
    if (typeof flags.host === "string" && flags.host.length > 0) body.hostId = flags.host;
    const session = await client.request("device.qr-pairing.start", body);

    // With --json the code goes to stderr, so stdout stays one JSON document.
    const out = opts.json ? io.stderr : io.stdout;
    out.write(`${renderQrHalfBlocks(session.qrMatrix)}\n`);
    out.write("On the phone: Wireless debugging → Pair device with QR code → scan.\n");

    let interrupted = false;
    io.onInterrupt?.(() => {
      interrupted = true;
    });
    let lastState = "waiting";
    for (;;) {
      if (interrupted) {
        await client
          .request("device.qr-pairing.cancel", { sessionId: session.sessionId })
          .catch(() => {});
        return { json: { sessionId: session.sessionId, state: "cancelled" }, text: "Cancelled." };
      }
      let status;
      try {
        status = await client.request("device.qr-pairing.status", {
          sessionId: session.sessionId,
        });
      } catch (err) {
        // A finished session is forgotten after a while: report it as expired.
        if (err?.status === 404) {
          status = { sessionId: session.sessionId, state: "expired" };
        } else {
          throw err;
        }
      }
      if (status.state === "pairing" && lastState !== "pairing") {
        out.write(`Pairing ${status.deviceName ?? "the phone"}…\n`);
      }
      lastState = status.state;
      // A code that expired or a pairing that failed is a non-zero exit.
      if (status.state === "connected") return { json: status, text: describe(status) };
      if (FINAL.has(status.state)) throw new Error(describe(status));
      await wait(POLL_MS);
    }
  };
}

import { randomInt, randomUUID } from "node:crypto";
import qrcode from "qrcode-generator";
import type {
  DiscoveredDevice,
  QrPairingStartResponse,
  QrPairingState,
  QrPairingStatusResponse,
} from "../shared/types.js";
import { isValidDeviceAddress } from "./device-address.js";

// Pairing a phone by QR code (#3745), as Android Studio's "Pair devices using
// Wi-Fi" does it. A session makes up a service name and a password and shows
// them as a QR code (`WIFI:T:ADB;S:<service>;P:<password>;;`). The phone scans
// it from Wireless debugging → Pair device with QR code, opens a pairing port
// and advertises `_adb-tls-pairing._tcp` under that service name. The session
// polls the host's mDNS snapshot for that name, pairs with the password, then
// connects to the same phone's `_adb-tls-connect._tcp` address.
//
// Matching is by the advertised service name and nothing else, so another
// phone in pairing mode on the same network is never paired by accident. The
// password lives only in this process's memory: it is never logged, never in
// an answer but the start's QR payload, never in the device row, and dropped
// the moment it has been used or the session ends.

/** How long a code stays scannable. */
export const QR_PAIRING_TTL_MS = 2 * 60 * 1000;
/** How often a session reads the host's mDNS snapshot. */
export const QR_PAIRING_POLL_MS = 1000;
/** After a pair, how long to wait for the phone's connect service. Android
 * advertises it while Wireless debugging is on, but it can land a moment
 * after the pairing service goes away. */
export const QR_PAIRING_CONNECT_WAIT_MS = 30 * 1000;
/** How long a finished session's outcome stays readable, so the dashboard's
 * next poll (or the CLI's) sees `connected` with its device. */
export const QR_PAIRING_RETAIN_MS = 60 * 1000;
/** Sessions running at once, across hosts: each polls a snapshot. */
export const QR_PAIRING_MAX_SESSIONS = 8;

const NAME_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const PASSWORD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function randomString(alphabet: string, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

/** The QR code as rows of `1` (dark) and `0`, without a quiet zone. */
export function qrMatrix(payload: string): string[] {
  const code = qrcode(0, "M");
  code.addData(payload);
  code.make();
  const size = code.getModuleCount();
  const rows: string[] = [];
  for (let r = 0; r < size; r++) {
    let row = "";
    for (let c = 0; c < size; c++) row += code.isDark(r, c) ? "1" : "0";
    rows.push(row);
  }
  return rows;
}

/** What a session needs from the host that pairs the phone. */
export interface QrPairingHostOps<TDevice> {
  /** The host's mDNS snapshot (the primary's, or an agent's). */
  discovered(): Promise<DiscoveredDevice[]>;
  pair(pairingAddress: string, password: string): Promise<void>;
  /** Claim the row and start the device: pair-and-connect's own tail. Throws
   * with a message the user can act on. */
  connect(connectAddress: string, name: string | null): Promise<TDevice>;
}

interface Session<TDevice> {
  id: string;
  serviceName: string;
  /** Null once used or once the session ended. */
  password: string | null;
  expiresAt: number;
  state: QrPairingState;
  ops: QrPairingHostOps<TDevice>;
  ticking: boolean;
  /** The discovery group (SRV hostname) of the phone that scanned the code. */
  groupId?: string;
  deviceName?: string;
  /** When the phone was matched (pairing began), and when the pair succeeded. */
  pairingSince?: number;
  pairedAt?: number;
  /** The connect (row claim + device start) is running: the deadline no
   * longer applies, the row is being created. */
  connecting?: boolean;
  device?: TDevice;
  error?: string;
  poll?: ReturnType<typeof setInterval>;
  expiry?: ReturnType<typeof setTimeout>;
  retain?: ReturnType<typeof setTimeout>;
}

function isFinal(state: QrPairingState): boolean {
  return state === "connected" || state === "failed" || state === "expired";
}

/** A name to show for the scanning phone. Its pairing record's instance name
 * is the session's own service name, which says nothing about the phone. */
function phoneName(entry: DiscoveredDevice, serviceName: string): string | undefined {
  if (entry.model) return entry.model;
  if (entry.name && entry.name !== serviceName) return entry.name;
  return undefined;
}

export class QrPairingSessions<TDevice> {
  private readonly sessions = new Map<string, Session<TDevice>>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  get size(): number {
    return this.sessions.size;
  }

  /** Starts a session. Throws when too many are running. */
  start(ops: QrPairingHostOps<TDevice>): QrPairingStartResponse {
    let live = 0;
    for (const s of this.sessions.values()) if (!isFinal(s.state)) live++;
    if (live >= QR_PAIRING_MAX_SESSIONS) {
      throw new Error("Too many QR pairing sessions are running — cancel one and try again.");
    }
    const serviceName = `mullion-${randomString(NAME_ALPHABET, 10)}`;
    const password = randomString(PASSWORD_ALPHABET, 10);
    const session: Session<TDevice> = {
      id: randomUUID(),
      serviceName,
      password,
      expiresAt: this.now() + QR_PAIRING_TTL_MS,
      state: "waiting",
      ops,
      ticking: false,
    };
    session.poll = setInterval(() => void this.tick(session), QR_PAIRING_POLL_MS);
    session.expiry = setTimeout(() => this.enforceDeadlines(session), QR_PAIRING_TTL_MS);
    session.poll.unref?.();
    session.expiry.unref?.();
    this.sessions.set(session.id, session);
    const qrPayload = `WIFI:T:ADB;S:${serviceName};P:${password};;`;
    return {
      sessionId: session.id,
      qrPayload,
      qrMatrix: qrMatrix(qrPayload),
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
  }

  /** The session's state, or undefined for an unknown (or long-gone) id. Also
   * nudges a poll, so a reader sees a change without waiting a whole tick. */
  status(id: string): QrPairingStatusResponse<TDevice> | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    this.enforceDeadlines(session);
    void this.tick(session);
    return {
      sessionId: session.id,
      state: session.state,
      expiresAt: new Date(session.expiresAt).toISOString(),
      ...(session.deviceName ? { deviceName: session.deviceName } : {}),
      ...(session.device !== undefined ? { device: session.device } : {}),
      ...(session.error ? { error: session.error } : {}),
    };
  }

  /** Cancels and forgets a session. A pair already in flight finishes on the
   * host's adb server, but nothing connects or creates a row after it. */
  cancel(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.stop(session);
    this.sessions.delete(id);
    return true;
  }

  /** Ends every session (server shutdown). */
  closeAll(): void {
    for (const session of this.sessions.values()) {
      this.stop(session);
      if (session.retain) clearTimeout(session.retain);
    }
    this.sessions.clear();
  }

  /** Ends a session whose deadline passed. Checked before any await (on every
   * tick and every status read), so a host that stops answering cannot keep a
   * session alive. A code no phone has scanned expires with its TTL; a pairing
   * in progress has its own deadline instead, so a scan in the last second is
   * not thrown away. */
  private enforceDeadlines(session: Session<TDevice>): void {
    if (session.state === "waiting" && this.now() >= session.expiresAt) {
      this.finish(session, "expired");
      return;
    }
    if (session.state === "pairing" && !session.connecting) {
      const since = session.pairedAt ?? session.pairingSince ?? this.now();
      if (this.now() - since >= QR_PAIRING_CONNECT_WAIT_MS) {
        this.finish(
          session,
          "failed",
          session.pairedAt === undefined
            ? "Pairing did not finish: the host did not answer. Try a new code."
            : "The phone paired but never advertised its connect address. Keep Wireless debugging on and try again, or use the pairing code with the device address.",
        );
      }
    }
  }

  private async tick(session: Session<TDevice>): Promise<void> {
    if (isFinal(session.state) || !this.sessions.has(session.id)) return;
    // Before the in-flight guard: a tick stuck on a host that stopped
    // answering must not keep the session past its deadline.
    this.enforceDeadlines(session);
    if (session.ticking || isFinal(session.state)) return;
    session.ticking = true;
    try {
      if (session.state === "waiting") await this.lookForScan(session);
      if (session.state === "pairing" && session.password === null) {
        await this.lookForConnect(session);
      }
    } catch {
      // A snapshot read that failed (an agent that did not answer) is not the
      // phone's fault: keep waiting, the next tick reads it again.
    } finally {
      session.ticking = false;
    }
  }

  private async lookForScan(session: Session<TDevice>): Promise<void> {
    const snapshot = await session.ops.discovered();
    if (session.state !== "waiting" || !this.sessions.has(session.id)) return;
    const entry = snapshot.find(
      (d) => d.pairingServiceName === session.serviceName && d.pairingAddress !== undefined,
    );
    if (!entry || !isValidDeviceAddress(entry.pairingAddress)) return;
    const password = session.password;
    if (password === null) return;
    // Flipped before the first await, so no second tick can pair again.
    session.state = "pairing";
    session.pairingSince = this.now();
    session.groupId = entry.id;
    session.deviceName = phoneName(entry, session.serviceName);
    try {
      await session.ops.pair(entry.pairingAddress, password);
    } catch (err) {
      this.finish(session, "failed", this.describe(err, password, "Pairing failed"));
      return;
    }
    session.password = null;
    // Cancelled, or past its deadline, while the pair ran: stop here.
    if (session.state !== "pairing" || !this.sessions.has(session.id)) return;
    session.pairedAt = this.now();
    // The connect service may already be in this snapshot.
    if (entry.connectAddress !== undefined) await this.connect(session, entry);
  }

  private async lookForConnect(session: Session<TDevice>): Promise<void> {
    const snapshot = await session.ops.discovered();
    if (session.state !== "pairing" || !this.sessions.has(session.id)) return;
    const entry = snapshot.find((d) => d.id === session.groupId);
    if (entry?.connectAddress !== undefined) {
      session.deviceName ??= phoneName(entry, session.serviceName);
      await this.connect(session, entry);
      return;
    }
    this.enforceDeadlines(session);
  }

  private async connect(session: Session<TDevice>, entry: DiscoveredDevice): Promise<void> {
    const address = entry.connectAddress;
    if (address === undefined || !isValidDeviceAddress(address)) {
      this.finish(session, "failed", "The phone advertised an address adb cannot dial.");
      return;
    }
    // Cancelled while pairing: nothing connects or creates a row after it.
    // (It runs inside a tick, so no second tick can connect meanwhile.)
    if (!this.sessions.has(session.id) || session.state !== "pairing") return;
    session.connecting = true;
    try {
      const device = await session.ops.connect(address, session.deviceName ?? null);
      if (!this.sessions.has(session.id) || session.state !== "pairing") return;
      session.device = device;
      this.finish(session, "connected");
    } catch (err) {
      this.finish(session, "failed", this.describe(err, null, "Connecting failed"));
    }
  }

  private describe(err: unknown, password: string | null, fallback: string): string {
    const message = err instanceof Error && err.message ? err.message : fallback;
    // Belt and braces: an adb error never quotes the password, but a message
    // that did would reach the dashboard.
    return password ? message.split(password).join("•••") : message;
  }

  private stop(session: Session<TDevice>): void {
    if (session.poll) clearInterval(session.poll);
    if (session.expiry) clearTimeout(session.expiry);
    session.poll = undefined;
    session.expiry = undefined;
    session.password = null;
  }

  private finish(session: Session<TDevice>, state: QrPairingState, error?: string): void {
    if (isFinal(session.state)) return;
    this.stop(session);
    session.state = state;
    if (error) session.error = error;
    session.retain = setTimeout(() => {
      if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    }, QR_PAIRING_RETAIN_MS);
    session.retain.unref?.();
  }
}

import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api/index.js";
import type { Device, QrPairingStartResponse, QrPairingStatus } from "../api/index.js";
import { usePolling } from "../hooks/usePolling.js";
import { SecondaryButton } from "../ui/primitives.js";
import { ErrorText } from "../ui/ErrorText.js";

// The QR-code tab of the pairing flow (#3745). It starts a pairing session on
// the flow's host, shows the session's code and follows the session until the
// phone that scanned it is connected. The server pairs and connects; this only
// draws and polls, and takes every state from the server (the countdown is
// display only). Leaving the tab (or the flow, or the host) cancels the session.

export const QR_STATUS_POLL_MS = 1000;
// A quiet zone of 4 modules, as the QR spec asks: a phone's scanner needs it.
const QUIET = 4;

/** The code as SVG: dark modules on white, in either theme, so it scans. */
function QrSvg({ matrix, label }: { matrix: string[]; label: string }) {
  const size = matrix.length + QUIET * 2;
  let path = "";
  matrix.forEach((row, r) => {
    for (let c = 0; c < row.length; c++) {
      if (row[c] === "1") path += `M${c + QUIET} ${r + QUIET}h1v1h-1z`;
    }
  });
  return (
    <svg
      className="qr-pairing-code"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function QrPairingTab({
  hostId,
  ready,
  onConnected,
  onStartFailed,
  onUseCode,
}: {
  /** The host whose adb server pairs the phone. A change starts a new session. */
  hostId: string;
  /** The flow's host list has loaded, so `hostId` is the one it will use. */
  ready: boolean;
  onConnected: (device: Device) => void;
  /** The session could not start. `unavailable`: the host cannot pair by QR
   * code at all (a 400: discovery off, an old agent); otherwise it may work on
   * a retry (too many sessions, a network blip). */
  onStartFailed: (message: string, unavailable: boolean) => void;
  /** "Use pairing code", offered when a pairing failed. */
  onUseCode: () => void;
}) {
  const [session, setSession] = useState<QrPairingStartResponse | null>(null);
  const [status, setStatus] = useState<QrPairingStatus | null>(null);
  // Bumped by "New code": a fresh session on the same host.
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const connectedRef = useRef(false);
  const onStartFailedRef = useRef(onStartFailed);
  useEffect(() => {
    onStartFailedRef.current = onStartFailed;
  }, [onStartFailed]);

  // One live session per (host, attempt). A start whose answer lands after
  // this effect was cleaned up (StrictMode's double effect, a host change) is
  // cancelled at once, so no orphan session keeps a code alive on the server.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    let startedId: string | null = null;
    api
      .startQrPairing(hostId)
      .then((started) => {
        if (cancelled) {
          api.cancelQrPairing(started.sessionId).catch(() => {});
          return;
        }
        startedId = started.sessionId;
        setSession(started);
        setStatus({ sessionId: started.sessionId, state: "waiting", expiresAt: started.expiresAt });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        onStartFailedRef.current(
          err instanceof ApiError ? err.message : "Could not start QR pairing.",
          err instanceof ApiError && err.statusCode === 400,
        );
      });
    return () => {
      cancelled = true;
      if (startedId !== null) api.cancelQrPairing(startedId).catch(() => {});
      setSession(null);
      setStatus(null);
    };
  }, [hostId, attempt, ready]);

  const state = status?.state;
  const live = session !== null && (state === "waiting" || state === "pairing");

  usePolling(
    (isCancelled) => {
      if (!session) return;
      api
        .getQrPairing(session.sessionId)
        .then((next) => {
          if (!isCancelled()) setStatus(next);
        })
        .catch((err: unknown) => {
          if (isCancelled()) return;
          // Forgotten by the server (finished long ago, or the server restarted).
          if (err instanceof ApiError && err.statusCode === 404) {
            setStatus((prev) => (prev ? { ...prev, state: "expired" } : prev));
          }
        });
    },
    QR_STATUS_POLL_MS,
    { enabled: live, immediate: false, deps: [session?.sessionId] },
  );

  // The countdown: display only, the server decides when the code expired.
  usePolling(() => setNow(Date.now()), 1000, { enabled: state === "waiting" });

  useEffect(() => {
    if (state === "connected" && status?.device && !connectedRef.current) {
      connectedRef.current = true;
      onConnected(status.device);
    }
  }, [state, status?.device, onConnected]);

  if (!session || !status) {
    return <div className="settings-readonly-value">Making a code…</div>;
  }

  const name = status.deviceName ?? "the phone";
  const remaining = Date.parse(status.expiresAt) - now;
  return (
    <div className="qr-pairing" data-state={state}>
      <div
        className={`qr-pairing-frame${state === "pairing" || state === "connected" ? " dim" : ""}${state === "expired" || state === "failed" ? " blur" : ""}`}
      >
        <QrSvg matrix={session.qrMatrix} label="QR code for Wireless debugging pairing" />
      </div>
      <p className="create-modal-field-hint qr-pairing-caption">
        On the phone: Wireless debugging → Pair device with QR code → scan.
      </p>
      <div className="qr-pairing-status" role="status">
        {state === "waiting" && (
          <span>
            Waiting for the phone…{" "}
            <span className="qr-pairing-countdown">{formatCountdown(remaining)}</span>
          </span>
        )}
        {state === "pairing" && <span>Pairing {name}…</span>}
        {state === "connected" && <span>Connected {name}.</span>}
        {state === "expired" && <span>The code expired.</span>}
        {state === "failed" && <ErrorText>{status.error ?? "Pairing failed."}</ErrorText>}
      </div>
      {(state === "expired" || state === "failed") && (
        <div className="qr-pairing-actions">
          <SecondaryButton onClick={() => setAttempt((n) => n + 1)}>New code</SecondaryButton>
          {state === "failed" && (
            <SecondaryButton onClick={onUseCode}>Use pairing code</SecondaryButton>
          )}
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useDashboardStore } from "../store/index.js";
import { ApiError } from "../api/index.js";
import type { Device, DiscoveredDevice, PairAndConnectBody } from "../api/index.js";
import { LOCAL_HOST_ID } from "../../../src/shared/constants.js";
import { usePolling } from "../hooks/usePolling.js";
import { useDeviceHosts } from "../hooks/useDeviceHosts.js";
import {
  canPair,
  hostOptionLabel,
  hostUnavailableReason,
  noHostReason,
} from "../deviceHostSupport.js";
import { Dropdown, SecondaryButton } from "../ui/primitives.js";
import { ErrorText } from "../ui/ErrorText.js";
import { QrPairingTab } from "./QrPairingTab.js";

// A UI-side cadence only: the backend's discovery cache is updated by mDNS
// events as they arrive (src/services/device-discovery.ts), so this just
// bounds how long a newly advertised phone takes to show up in the list.
export const DISCOVERY_POLL_MS = 2500;
// How long the "Looking for nearby devices…" state lasts before the manual
// form opens on its own (issue #1379). Scanning keeps going after this, so a
// phone that shows up late still appears above the manual form.
export const DISCOVERY_TIMEOUT_MS = 3000;

// Same rule as routes/devices.ts's isValidPairingCode — checked here so
// "Pair & Connect" stays disabled instead of round-tripping a 400.
const PAIRING_CODE_PATTERN = /^\d{6}$/;

function describeDiscovered(entry: DiscoveredDevice): string {
  const label = entry.name || entry.model || entry.host;
  return label === entry.host ? entry.host : `${label} · ${entry.host}`;
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="create-modal-field">
      <span className="create-modal-field-label">{label}</span>
      <span className="create-modal-input-row">{children}</span>
      {hint && <span className="create-modal-field-hint">{hint}</span>}
    </label>
  );
}

// The hint for pairing the phone that shows the dashboard: it cannot show the
// pairing code and this form at once.
export const OWN_PHONE_HINT =
  "Pairing this phone? Open Settings in split screen, or switch apps to read the 6-digit code.";

// Pairing a phone over Wireless debugging, inline in the right sidebar's
// Devices view (#3744; it was Settings' modal PairDeviceDialog, #1379). The
// UI for #1378's mDNS discovery and atomic pair-and-connect endpoint: the
// user picks a discovered phone (or types its addresses by hand behind "Pair
// manually"), enters the 6-digit code, and one POST does the rest.
//
// No backdrop, no Presence: the view swaps its list for this and back. It
// renders its own footer (Cancel, Pair & Connect). A second way to pair (a QR
// code, #3745) is a tab above the form; everything below the host picker is
// the pairing-code method.
export function PairDeviceFlow({
  onDone,
  onCancel,
  ownPhone = false,
  initialTab,
}: {
  /** A successful pair-and-connect, with the device it created. */
  onDone: (device: Device) => void;
  onCancel: () => void;
  /** The dashboard runs on the phone being paired: show how to read the code. */
  ownPhone?: boolean;
  /** The tab to open on. Default: QR code, or the pairing code when
   * `ownPhone` (a phone cannot scan its own screen). */
  initialTab?: "qr" | "code";
}) {
  // The hosts that can run devices; a host picker appears when more than one
  // can pair a phone. The same read as Settings → Devices.
  const deviceHosts = useDeviceHosts();
  // The view swapped its list (and the ＋ that opened this) for the flow, so
  // focus comes here rather than falling to <body>.
  const rootRef = useRef<HTMLElement>(null);
  useEffect(() => rootRef.current?.focus({ preventScroll: true }), []);
  // QR code first (#3745), unless the dashboard IS the phone: it cannot scan
  // its own screen. A session that cannot start falls back to the code tab.
  const [tab, setTab] = useState<"qr" | "code">(initialTab ?? (ownPhone ? "code" : "qr"));
  const [qrUnavailable, setQrUnavailable] = useState(false);
  // Why the QR session did not start, shown on the code tab it fell back to.
  const [qrNote, setQrNote] = useState<string | null>(null);
  const listDiscovered = useDashboardStore((s) => s.listDiscovered);
  const notePhonePaired = useDashboardStore((s) => s.notePhonePaired);
  const pairAndConnect = useDashboardStore((s) => s.pairAndConnect);

  const [chosenHostId, setHostId] = useState(LOCAL_HOST_ID);
  const [hostPicked, setHostPicked] = useState(false);
  // Set when listing an agent's phones fails (503 unreachable, 400 unknown or
  // outdated agent) — shown instead of the "No devices found" hint.
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredDevice[]>([]);
  const [scanTimedOut, setScanTimedOut] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // `null` = nothing decided yet (manual form closed, lone-phone auto-pick
  // active); a boolean = the form's latched state, set either by the user's
  // own toggle or by the scan timing out empty-handed. Latched so a phone
  // that shows up later lands in the list without yanking an auto-opened
  // form shut mid-typing — the user picks it (or hides the form) themselves.
  const [manualChoice, setManualChoice] = useState<boolean | null>(null);
  // Read by the timeout below, which fires once from a mount-time closure.
  const pairableCountRef = useRef(0);

  const [pairingCode, setPairingCode] = useState("");
  const [name, setName] = useState("");
  const [pairingAddress, setPairingAddress] = useState("");
  const [connectAddress, setConnectAddress] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // "Set up your phone": open while the scan has found no pairable phone, and
  // closed once one appears (a user who sees their phone listed has done the
  // setup). The user can still toggle it; the next 0 <-> some change wins.
  const [setupOpen, setSetupOpen] = useState(true);
  const [setupForPairable, setSetupForPairable] = useState(false);

  // The code tab's scan, and its timeout, run from the first time the tab shows.
  const codeShown = tab === "code";
  useEffect(() => {
    if (!codeShown) return;
    const id = setTimeout(() => {
      setScanTimedOut(true);
      if (pairableCountRef.current === 0) setManualChoice((prev) => prev ?? true);
    }, DISCOVERY_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, [codeShown]);

  // Every host stays listed so the picker is honest about the primary; one
  // that can't pair a phone is shown disabled.
  const hostOptions = (deviceHosts ?? []).map((h) => ({
    value: h.hostId,
    label: hostOptionLabel(h, "pair"),
    disabled: !canPair(h),
  }));
  // Until the user picks one, the first host that can pair (the primary may
  // have no adb of its own while an agent has). An explicit pick is kept even
  // if that host later turns unreachable: the scan then says so, instead of
  // pairing silently moving elsewhere.
  const hostId = hostPicked
    ? chosenHostId
    : (hostOptions.find((o) => !o.disabled)?.value ?? chosenHostId);

  usePolling(
    (isCancelled) => {
      listDiscovered(hostId)
        .then((list) => {
          if (isCancelled()) return;
          setDiscoverError(null);
          setDiscovered(list);
          const pairableIds = list
            .filter((entry) => entry.pairingAddress !== undefined)
            .map((entry) => entry.id);
          pairableCountRef.current = pairableIds.length;
          if (manualChoice === true) return;
          // The auto-pick for a lone pairable phone is stored as a real
          // selection (not derived per render), so a second phone showing up
          // on a later tick doesn't yank the code/name fields away mid-typing.
          // A selection whose phone dropped off the scan (screen closed, out
          // of range) is replaced by the lone remaining pairable phone if
          // there is exactly one, else cleared — never submitted stale.
          const kept = selectedId !== null && pairableIds.includes(selectedId);
          const next = kept ? selectedId : pairableIds.length === 1 ? pairableIds[0] : null;
          if (next !== selectedId) {
            setSelectedId(next);
            // A device address typed for the previous phone must not ride
            // along as an override for a different one (Hermes review).
            setConnectAddress("");
          }
        })
        // The primary's endpoint never errors (disabled discovery is `[]`); an
        // agent's can (503/400), and the backend's message says why. Any other
        // failure (a network blip) keeps the previous snapshot until the next tick.
        .catch((err: unknown) => {
          if (isCancelled()) return;
          if (err instanceof ApiError && (err.statusCode === 503 || err.statusCode === 400)) {
            setDiscovered([]);
            pairableCountRef.current = 0;
            setDiscoverError(err.message);
          }
        });
    },
    DISCOVERY_POLL_MS,
    // Waits for the hosts, so a primary that cannot pair is never scanned
    // while the host that can is still being read. A failed read settles on [].
    { enabled: codeShown && !submitting && deviceHosts !== null, deps: [hostId] },
  );

  const showHostPicker = hostOptions.length > 1;
  // Why the host in use cannot pair, in full (naming the setting that fixes
  // it): the picked host's own reason, or, when no host can pair, each one's.
  const selectedHost = deviceHosts?.find((h) => h.hostId === hostId);
  const hostReason = !deviceHosts
    ? null
    : hostOptions.some((o) => !o.disabled)
      ? selectedHost
        ? hostUnavailableReason(selectedHost, "pair")
        : null
      : noHostReason(deviceHosts, "pair");

  const changeHost = (next: string) => {
    setHostPicked(true);
    if (next === hostId) return;
    setHostId(next);
    // Another host may pair by QR code where this one could not.
    setQrUnavailable(false);
    setQrNote(null);
    // Nothing scanned on the old host applies to the new one.
    setDiscovered([]);
    setDiscoverError(null);
    pairableCountRef.current = 0;
    setSelectedId(null);
    setConnectAddress("");
    setPairingAddress("");
    setError(null);
  };

  // Android only advertises the pairing service while its "Pair device with
  // pairing code" screen is open, and pair-and-connect can't pair without
  // it — a connect-only entry is an already-paired phone (reconnecting
  // those is issue #1380's job), so it's listed but not selectable.
  const pairable = discovered.filter((entry) => entry.pairingAddress !== undefined);
  // A boolean, so the comparison is stable across renders (it converges).
  const hasPairable = pairable.length > 0;
  if (hasPairable !== setupForPairable) {
    setSetupForPairable(hasPairable);
    setSetupOpen(!hasPairable);
  }
  const toggleSetup = (event: MouseEvent) => {
    // Controlled: the summary's default toggle would fight the `open` prop.
    event.preventDefault();
    setSetupOpen((open) => !open);
  };
  const hostName = deviceHosts?.find((h) => h.hostId === hostId)?.name ?? "this computer";
  const manualOpen = manualChoice ?? false;
  const selected = pairable.find((entry) => entry.id === selectedId);
  const mode: "discovery" | "manual" | null = manualOpen ? "manual" : selected ? "discovery" : null;

  const codeValid = PAIRING_CODE_PATTERN.test(pairingCode);
  const canSubmit =
    !submitting &&
    codeValid &&
    ((mode === "discovery" &&
      (selected?.connectAddress !== undefined || connectAddress.trim() !== "")) ||
      (mode === "manual" && pairingAddress.trim() !== "" && connectAddress.trim() !== ""));

  const select = (entry: DiscoveredDevice) => {
    setSelectedId(entry.id);
    setManualChoice(false);
    setConnectAddress("");
    setError(null);
  };

  const toggleManual = () => {
    const next = !manualOpen;
    setManualChoice(next);
    // Closing the manual form re-applies the lone-phone auto-pick right
    // away instead of waiting for the next scan tick to do it.
    setSelectedId(next ? null : pairable.length === 1 ? pairable[0].id : null);
    setConnectAddress("");
    setError(null);
  };

  const submit = () => {
    if (!canSubmit) return;
    const trimmedName = name.trim() || undefined;
    const trimmedConnect = connectAddress.trim();
    const hostField = hostId === LOCAL_HOST_ID ? {} : { hostId };
    const body: PairAndConnectBody =
      mode === "discovery" && selected
        ? {
            discoveryId: selected.id,
            pairingCode,
            name: trimmedName,
            // Only an entry that never advertised its connect port shows the
            // override field, so only it may send one.
            ...(selected.connectAddress === undefined && trimmedConnect
              ? { connectAddress: trimmedConnect }
              : {}),
            ...hostField,
          }
        : {
            pairingAddress: pairingAddress.trim(),
            connectAddress: trimmedConnect,
            pairingCode,
            name: trimmedName,
            ...hostField,
          };
    setError(null);
    setSubmitting(true);
    pairAndConnect(body)
      .then((device) => onDone(device))
      .catch((err: unknown) => {
        // Rendered verbatim — the backend's own messages already say what to
        // do next (wrong code, "re-open the picker", 409 already active).
        setError(err instanceof ApiError ? err.message : "Could not pair this device");
      })
      .finally(() => setSubmitting(false));
  };

  // The setup steps sit under either tab; step 4 follows the tab.
  const setup = (
    <details className="pair-device-setup" open={setupOpen}>
      <summary onClick={toggleSetup}>Set up your phone</summary>
      <ol>
        <li>Same Wi-Fi as {hostName}.</li>
        <li>Settings → About phone → tap Build number 7 times (turns on Developer options).</li>
        <li>Developer options → Wireless debugging → on.</li>
        <li>
          {tab === "qr"
            ? "Pair device with QR code → scan the code above."
            : "Pair device with pairing code → enter the 6-digit code here."}
        </li>
      </ol>
    </details>
  );

  const onQrConnected = useCallback(
    (device: Device) => {
      notePhonePaired();
      onDone(device);
    },
    [notePhonePaired, onDone],
  );
  // Either way the code tab takes over; only a host that cannot pair by QR
  // code (a 400) disables the QR tab, a failure that may pass keeps it open.
  const onQrStartFailed = useCallback((message: string, unavailable: boolean) => {
    setQrNote(message);
    setQrUnavailable(unavailable);
    setTab("code");
  }, []);

  const onEnter = (e: KeyboardEvent) => {
    if (e.key === "Enter") submit();
  };

  return (
    <section ref={rootRef} tabIndex={-1} className="pair-device-flow" aria-label="Pair a phone">
      <div className="create-modal-body">
        {ownPhone && (
          <div className="settings-footer-note pair-device-own-phone" role="note">
            {OWN_PHONE_HINT}
          </div>
        )}
        {showHostPicker && (
          <div className="create-modal-field">
            <span className="create-modal-field-label">Host</span>
            <Dropdown
              ariaLabel="Host"
              options={hostOptions}
              value={hostId}
              onChange={changeHost}
              disabled={submitting}
            />
            <span className="create-modal-field-hint">
              The machine whose adb server pairs the phone — it must be on the phone's network.
            </span>
            {hostReason && (
              <span className="create-modal-field-hint" role="note">
                {hostReason}
              </span>
            )}
          </div>
        )}
        {!showHostPicker && hostReason && (
          <p className="create-modal-field-hint" role="note">
            {hostReason}
          </p>
        )}
        <div className="pair-device-tabs" role="tablist" aria-label="How to pair">
          <button
            type="button"
            role="tab"
            id="pair-tab-qr"
            aria-selected={tab === "qr"}
            aria-controls="pair-panel"
            className={tab === "qr" ? "active" : undefined}
            onClick={() => setTab("qr")}
            disabled={submitting || qrUnavailable}
            title={qrUnavailable ? (qrNote ?? undefined) : undefined}
          >
            QR code
          </button>
          <button
            type="button"
            role="tab"
            id="pair-tab-code"
            aria-selected={tab === "code"}
            aria-controls="pair-panel"
            className={tab === "code" ? "active" : undefined}
            onClick={() => setTab("code")}
          >
            Pairing code
          </button>
        </div>
        {qrNote !== null && tab === "code" && (
          <div className="settings-footer-note pair-device-qr-unavailable" role="note">
            {qrNote}
          </div>
        )}
        <div
          id="pair-panel"
          role="tabpanel"
          aria-labelledby={tab === "qr" ? "pair-tab-qr" : "pair-tab-code"}
          className="pair-device-panel"
        >
          {tab === "qr" ? (
            <>
              <QrPairingTab
                hostId={hostId}
                ready={deviceHosts !== null}
                onConnected={onQrConnected}
                onStartFailed={onQrStartFailed}
                onUseCode={() => setTab("code")}
              />
              {setup}
            </>
          ) : (
            <>
              <div className="create-modal-field">
                <span className="create-modal-field-label">Nearby devices</span>
                {discoverError !== null && <ErrorText>{discoverError}</ErrorText>}
                {discovered.length === 0 && discoverError === null && !scanTimedOut && (
                  <div className="settings-readonly-value">Looking for nearby devices…</div>
                )}
                {discovered.length === 0 && discoverError === null && scanTimedOut && (
                  <span className="create-modal-field-hint">
                    No devices found yet — still looking. Make sure the phone is on the same
                    network, or pair manually below.
                  </span>
                )}
                {discovered.length > 0 && (
                  <div role="radiogroup" aria-label="Nearby devices" className="settings-list">
                    {discovered.map((entry) => {
                      const canPair = entry.pairingAddress !== undefined;
                      return (
                        <label
                          key={entry.id}
                          className={`settings-list-row${canPair ? "" : " unavailable"}`}
                          style={{ cursor: canPair ? "pointer" : "default" }}
                        >
                          <input
                            type="radio"
                            name="discovered-device"
                            checked={mode === "discovery" && selected?.id === entry.id}
                            disabled={!canPair || submitting}
                            onChange={() => select(entry)}
                          />
                          <span className="settings-list-row-title">
                            {describeDiscovered(entry)}
                          </span>
                          {!canPair && (
                            <span className="settings-list-row-subtitle">
                              Open “Pair device with pairing code” on the phone
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
              {setup}

              <div>
                <SecondaryButton onClick={toggleManual} disabled={submitting}>
                  {manualOpen ? "Hide manual pairing" : "Pair manually"}
                </SecondaryButton>
              </div>

              {mode === "manual" && (
                <>
                  <Field
                    label="Pairing address"
                    hint="From the Pair device with pairing code dialog — host:port."
                  >
                    <input
                      className="mono"
                      placeholder="192.168.1.23:41234"
                      value={pairingAddress}
                      onChange={(e) => setPairingAddress(e.target.value)}
                      onKeyDown={onEnter}
                    />
                  </Field>
                  <Field
                    label="Device address"
                    hint="A DIFFERENT port than pairing — shown at the top of the Wireless debugging screen."
                  >
                    <input
                      className="mono"
                      placeholder="192.168.1.23:37251"
                      value={connectAddress}
                      onChange={(e) => setConnectAddress(e.target.value)}
                      onKeyDown={onEnter}
                    />
                  </Field>
                </>
              )}

              {mode === "discovery" && selected && selected.connectAddress === undefined && (
                <Field
                  label="Device address"
                  hint="This phone hasn't advertised its connect port — enter the host:port shown at the top of its Wireless debugging screen."
                >
                  <input
                    className="mono"
                    placeholder="192.168.1.23:37251"
                    value={connectAddress}
                    onChange={(e) => setConnectAddress(e.target.value)}
                    onKeyDown={onEnter}
                  />
                </Field>
              )}

              {mode !== null && (
                <>
                  <Field label="Pairing code" hint="The 6-digit code shown on the phone.">
                    <input
                      className="mono"
                      placeholder="123456"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={pairingCode}
                      onChange={(e) => setPairingCode(e.target.value.replace(/\D/g, ""))}
                      onKeyDown={onEnter}
                    />
                  </Field>
                  <Field label="Name" hint="Optional — falls back to the device address.">
                    <input
                      placeholder="My Pixel"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      onKeyDown={onEnter}
                    />
                  </Field>
                </>
              )}

              {error && <ErrorText>{error}</ErrorText>}
            </>
          )}
        </div>
      </div>

      <div className="create-modal-footer">
        <span className="create-modal-footer-hint">
          {tab === "qr"
            ? "Pairing starts when the phone scans the code."
            : mode === null
              ? "Pick a device above, or pair manually."
              : "Pairs and connects in one step."}
        </span>
        <button type="button" className="create-modal-cancel" onClick={onCancel}>
          Cancel
        </button>
        {tab === "code" && (
          <button
            type="button"
            className="create-modal-submit"
            onClick={submit}
            disabled={!canSubmit}
          >
            {submitting ? "Pairing…" : "Pair & Connect"}
          </button>
        )}
      </div>
    </section>
  );
}

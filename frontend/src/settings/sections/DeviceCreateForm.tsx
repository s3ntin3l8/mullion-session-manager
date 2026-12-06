import { useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
import { useDashboardStore } from "../../store/index.js";
import { api, ApiError } from "../../api/index.js";
import type {
  Device,
  DeviceHostEntry,
  DevicePlatform,
  IosSimulator,
  SystemImage,
} from "../../api/index.js";
import { LOCAL_HOST_ID } from "../../../../src/shared/constants.js";
import { normalizeAvdHardware } from "../../../../src/shared/avd-hardware.js";
import { useAsyncData } from "../../hooks/useAsyncData.js";
import { Dropdown, Row, SecondaryButton, TextInput } from "../../ui/primitives.js";
import {
  canRunEmulators,
  hostOptionLabel,
  hostUnavailableReason,
  noHostReason,
} from "../../deviceHostSupport.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { NewSimulatorForm } from "./NewSimulatorForm.js";
import { SimulatorPicker } from "./SimulatorPicker.js";
import { viewSimulators } from "./simulatorList.js";

// Same allowlist as src/routes/avds.ts's own AVD_NAME_PATTERN — checked
// client-side too so a bad name fails fast instead of round-tripping to the
// server first; the server's own check is still authoritative. Two
// independent, single-pass regexes (not one combined pattern) — see that
// file's own comment on the catastrophic-backtracking regex CodeQL caught
// in an earlier, combined version of this check.
const AVD_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const AVD_NAME_HAS_ALPHANUMERIC = /[A-Za-z0-9]/;

function isAvdNameValid(name: string): boolean {
  return AVD_NAME_PATTERN.test(name) && AVD_NAME_HAS_ALPHANUMERIC.test(name);
}

function avdHardwareError(sdcard: string, ram: string, data: string): string | null {
  const result = normalizeAvdHardware({
    sdcardSize: sdcard,
    ramSize: ram,
    dataPartitionSize: data,
  });
  return result.ok ? null : result.message;
}

function optionalSize(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// Names what's wrong with *this* value (the Row desc already states the
// allowed set). Gating on the raw length (not trim) so a whitespace-only
// name still gets an explanation instead of silently greying out Create AVD.
function describeAvdNameError(raw: string): string | null {
  if (raw.length === 0) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "This name is only whitespace — use a name with letters or digits.";
  }
  if (AVD_NAME_PATTERN.test(trimmed)) {
    if (AVD_NAME_HAS_ALPHANUMERIC.test(trimmed)) return null;
    return `“${trimmed}” needs at least one letter or digit.`;
  }
  const badChars = [
    ...new Set(
      Array.from(trimmed)
        .filter((ch) => !AVD_NAME_PATTERN.test(ch))
        .map((ch) => {
          if (ch.trim() === "" || /\p{Cf}/u.test(ch)) {
            return ch === " "
              ? "space"
              : `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
          }
          return ch;
        }),
    ),
  ];
  return `“${trimmed}” contains ${badChars.join(", ")} — remove ${badChars.length === 1 ? "it" : "them"}.`;
}

function describeSystemImage(image: SystemImage): string {
  if (image.apiLevel && image.tagDisplay) {
    return `API ${image.apiLevel} — ${image.tagDisplay} (${image.abi ?? image.packagePath})`;
  }
  return image.packagePath;
}

// The compact form's value for "make a new AVD" in the Virtual device picker.
const NEW_AVD = "\u0000new";

// A compact field: the sidebar's label-above-control layout (the create-modal
// classes the pairing flow uses), where Settings has its two-column Row.
function CompactField({
  label,
  hint,
  input = false,
  children,
}: {
  label: string;
  hint?: ReactNode;
  // A text input sits in the bordered input row; a Dropdown brings its own.
  input?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="create-modal-field">
      <span className="create-modal-field-label">{label}</span>
      {input ? <span className="create-modal-input-row">{children}</span> : children}
      {hint && <span className="create-modal-field-hint">{hint}</span>}
    </div>
  );
}

export function DeviceCreateForm({
  platform,
  deviceHosts,
  devices,
  installStatus,
  onCreated,
  onSimulatorsLoaded,
  compact = false,
  onShowScreen,
  onCancel,
  onOpenSettings,
}: {
  // Fixed by the section that opened the form (Android or iOS Simulator).
  platform: DevicePlatform;
  // The hosts and the platforms each runs; null until loaded.
  deviceHosts: DeviceHostEntry[] | null;
  devices: Device[];
  installStatus: string;
  // The device just created (and booted: POST /api/devices starts it).
  onCreated: (device: Device) => void;
  onSimulatorsLoaded: (hostId: string, byUdid: Record<string, IosSimulator>) => void;
  // The sidebar's Devices view (#3749): Android only. The existing AVD picker
  // comes first, a new AVD is its last option, its sizes sit under "More
  // options", one Create makes the AVD and then the device, and a "Show its
  // screen here" box decides whether onShowScreen runs after onCreated.
  // Installing images stays in Settings (onOpenSettings). Settings keeps the
  // full layout, without any of these.
  compact?: boolean;
  onShowScreen?: (device: Device) => void;
  onCancel?: () => void;
  onOpenSettings?: () => void;
}) {
  const createDevice = useDashboardStore((s) => s.createDevice);
  const createIosDevice = useDashboardStore((s) => s.createIosDevice);

  const [createHostId, setCreateHostId] = useState(LOCAL_HOST_ID);
  const [avdName, setAvdName] = useState("");
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [simulators, setSimulators] = useState<IosSimulator[]>([]);
  const [simulatorsLoaded, setSimulatorsLoaded] = useState(false);
  const [simulatorsError, setSimulatorsError] = useState<string | null>(null);
  const [simulatorUdid, setSimulatorUdid] = useState("");

  const [avds, setAvds] = useState<string[]>([]);
  const [avdsLoaded, setAvdsLoaded] = useState(false);
  const [avdsError, setAvdsError] = useState<string | null>(null);

  const [newAvdOpen, setNewAvdOpen] = useState(false);
  const [newAvdName, setNewAvdName] = useState("");
  const [systemImages, setSystemImages] = useState<SystemImage[]>([]);
  const [deviceProfiles, setDeviceProfiles] = useState<string[]>([]);
  const [selectedSystemImage, setSelectedSystemImage] = useState("");
  const [selectedDeviceProfile, setSelectedDeviceProfile] = useState("");
  const [sdcardSize, setSdcardSize] = useState("");
  const [ramSize, setRamSize] = useState("");
  const [dataPartitionSize, setDataPartitionSize] = useState("");
  const [provisioningLoaded, setProvisioningLoaded] = useState(false);
  const [creatingAvd, setCreatingAvd] = useState(false);
  const [createAvdError, setCreateAvdError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [showScreen, setShowScreen] = useState(true);
  // Compact replaces the view's list (and the ＋ that opened it), so focus
  // comes to the form rather than falling to <body>, as in PairDeviceFlow.
  const compactRootRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (compact) compactRootRef.current?.focus({ preventScroll: true });
  }, [compact]);
  const avdNameError = describeAvdNameError(newAvdName);

  const iosHosts = useMemo(
    () =>
      (deviceHosts ?? []).filter(
        (h) =>
          h.status === "ok" &&
          h.platforms?.includes("ios") &&
          h.iosKinds?.includes("emulator") !== false,
      ),
    [deviceHosts],
  );
  const hasIosHost = iosHosts.length > 0;
  const effectiveCreatePlatform: DevicePlatform = platform;

  const hostOptions = useMemo(() => {
    if (effectiveCreatePlatform === "ios") {
      if (iosHosts.length < 2) return [];
      return iosHosts.map((h) => ({ value: h.hostId, label: h.name, disabled: false }));
    }
    // Every host is listed, so the picker is honest about each; one that
    // cannot run an emulator is disabled, and says why in a few words.
    if (!deviceHosts || deviceHosts.length < 2) return [];
    return deviceHosts.map((h) => ({
      value: h.hostId,
      label: hostOptionLabel(h, "emulator"),
      disabled: !canRunEmulators(h),
    }));
  }, [deviceHosts, effectiveCreatePlatform, iosHosts]);
  const singleRemoteIosHost =
    effectiveCreatePlatform === "ios" &&
    iosHosts.length === 1 &&
    iosHosts[0].hostId !== LOCAL_HOST_ID
      ? iosHosts[0]
      : null;
  const showHostPicker = hostOptions.length > 1;
  // Until the user picks one, the first host that can run an emulator (the
  // primary may have no emulator of its own while an agent has), as the
  // pairing flow does.
  const effectiveHostId =
    effectiveCreatePlatform === "ios"
      ? iosHosts.some((h) => h.hostId === createHostId)
        ? createHostId
        : (iosHosts[0]?.hostId ?? LOCAL_HOST_ID)
      : hostOptions.some((o) => o.value === createHostId && !o.disabled)
        ? createHostId
        : (hostOptions.find((o) => !o.disabled)?.value ?? LOCAL_HOST_ID);
  // The Android host's name for the AVD row ("this machine" for the primary),
  // and why it cannot run an emulator, in full: its own reason, or, when no
  // host can, each one's. Mirrors the iOS section's reason (#3510).
  const androidHost = deviceHosts?.find((h) => h.hostId === effectiveHostId);
  const androidHostLabel =
    effectiveHostId === LOCAL_HOST_ID
      ? "this machine"
      : (androidHost?.name ?? "the selected machine");
  const emulatorReason =
    effectiveCreatePlatform !== "android" || !deviceHosts
      ? null
      : deviceHosts.some(canRunEmulators)
        ? androidHost
          ? hostUnavailableReason(androidHost, "emulator")
          : null
        : noHostReason(deviceHosts, "emulator");
  const hostQuery = effectiveHostId === LOCAL_HOST_ID ? undefined : effectiveHostId;

  useAsyncData(
    () => api.listAvds(hostQuery).then(({ avds: list }) => list),
    (list) => {
      setAvds(list);
      setAvdsLoaded(true);
      setAvdsError(null);
      setAvdName((prev) => (list.includes(prev) ? prev : (list[0] ?? "")));
      // Compact has no separate "+ New AVD" button: with nothing to pick, the
      // picker's only option, a new one, is what is shown.
      if (compact && list.length === 0) setNewAvdOpen(true);
    },
    (err: unknown) => {
      setAvdsError(err instanceof ApiError ? err.message : "Could not load AVDs");
      setAvdsLoaded(true);
    },
    [effectiveCreatePlatform, hostQuery],
    {
      enabled: effectiveCreatePlatform === "android",
      // Another host's AVDs are not this one's: nothing from the last host shows.
      onStart: () => {
        setAvds([]);
        setAvdsLoaded(false);
        setAvdsError(null);
      },
    },
  );

  useAsyncData(
    () =>
      Promise.all([api.listSystemImages(hostQuery), api.listDeviceProfiles(hostQuery)]).then(
        ([imagesResult, profilesResult]) => ({ imagesResult, profilesResult }),
      ),
    ({ imagesResult, profilesResult }) => {
      setSystemImages(imagesResult.systemImages);
      setDeviceProfiles(profilesResult.deviceProfiles);
      setProvisioningLoaded(true);
      setCreateAvdError(null);
      setSelectedSystemImage((prev) => prev || (imagesResult.systemImages[0]?.packagePath ?? ""));
      setSelectedDeviceProfile((prev) => prev || (profilesResult.deviceProfiles[0] ?? ""));
    },
    (err: unknown) => {
      setCreateAvdError(
        err instanceof ApiError ? err.message : "Could not load system images/device profiles",
      );
      setProvisioningLoaded(true);
    },
    [newAvdOpen, hostQuery],
    { enabled: newAvdOpen },
  );

  const newAvdOpenRef = useRef(newAvdOpen);
  useEffect(() => {
    newAvdOpenRef.current = newAvdOpen;
  }, [newAvdOpen]);
  useAsyncData(
    async () => {
      if (!newAvdOpenRef.current) return null;
      const { systemImages: images } = await api.listSystemImages(hostQuery);
      return images;
    },
    (images) => {
      if (!images) return;
      setSystemImages(images);
      setSelectedSystemImage((prev) =>
        prev && images.some((img) => img.packagePath === prev)
          ? prev
          : (images[0]?.packagePath ?? ""),
      );
    },
    () => {},
    [installStatus],
    { enabled: installStatus === "done" },
  );

  useAsyncData(
    () => api.listSimulators(effectiveHostId),
    (list) => {
      setSimulators(list);
      setSimulatorsLoaded(true);
      setSimulatorsError(null);
      onSimulatorsLoaded(effectiveHostId, Object.fromEntries(list.map((s) => [s.udid, s])));
    },
    (err: unknown) => {
      setSimulatorsError(err instanceof ApiError ? err.message : "Could not load simulators");
      setSimulatorsLoaded(true);
    },
    [effectiveCreatePlatform, effectiveHostId],
    {
      enabled: effectiveCreatePlatform === "ios" && hasIosHost,
      onStart: () => {
        setSimulators([]);
        setSimulatorsLoaded(false);
        setSimulatorsError(null);
      },
    },
  );

  const activeIosUdids = useMemo(
    () =>
      new Set(
        devices
          .filter(
            (d) =>
              d.platform === "ios" &&
              d.status === "active" &&
              d.hostId === effectiveHostId &&
              d.udid,
          )
          .map((d) => d.udid as string),
      ),
    [devices, effectiveHostId],
  );
  const selectedSimulatorUdid = useMemo(() => {
    if (
      simulatorUdid &&
      simulators.some((s) => s.udid === simulatorUdid && !activeIosUdids.has(s.udid))
    ) {
      return simulatorUdid;
    }
    // The first one the picker shows: a used simulator on the newest runtime,
    // not whatever simctl happens to list first (the oldest, never booted).
    const shown = viewSimulators(simulators, {
      query: "",
      showAll: false,
      activeUdids: activeIosUdids,
    }).groups.flatMap((g) => g.simulators);
    return (
      shown.find((s) => !activeIosUdids.has(s.udid))?.udid ??
      simulators.find((s) => !activeIosUdids.has(s.udid))?.udid ??
      simulators[0]?.udid ??
      ""
    );
  }, [simulatorUdid, simulators, activeIosUdids]);

  // An empty Name falls back to the selected simulator's or AVD's own name, so
  // the placeholder shows that name, not a fixed example that reads as the
  // name the device will get (#3516). Nothing selected: no placeholder.
  const defaultName =
    effectiveCreatePlatform === "ios"
      ? activeIosUdids.has(selectedSimulatorUdid)
        ? ""
        : (simulators.find((s) => s.udid === selectedSimulatorUdid)?.name ?? "")
      : compact && newAvdOpen
        ? newAvdName.trim()
        : avdName;

  const submitCreate = () => {
    if (creating) return;
    if (effectiveCreatePlatform === "ios") {
      if (!selectedSimulatorUdid || activeIosUdids.has(selectedSimulatorUdid)) return;
      setCreateError(null);
      setCreating(true);
      createIosDevice(
        selectedSimulatorUdid,
        name.trim() || undefined,
        effectiveHostId === LOCAL_HOST_ID ? undefined : effectiveHostId,
      )
        .then((device) => {
          onCreated(device);
        })
        .catch((err: unknown) => {
          setCreateError(err instanceof ApiError ? err.message : "Could not create this device");
        })
        .finally(() => setCreating(false));
      return;
    }
    createAndroid(avdName);
  };

  const createAndroid = (avd: string) => {
    const trimmedAvdName = avd.trim();
    if (!trimmedAvdName) return;
    setCreateError(null);
    setCreating(true);
    createDevice(
      trimmedAvdName,
      name.trim() || undefined,
      effectiveHostId === LOCAL_HOST_ID ? undefined : effectiveHostId,
    )
      .then((device) => {
        onCreated(device);
        if (compact && showScreen) onShowScreen?.(device);
      })
      .catch((err: unknown) => {
        setCreateError(err instanceof ApiError ? err.message : "Could not create this device");
      })
      .finally(() => setCreating(false));
  };

  const submitCreateAvd = () => {
    void createNewAvd();
  };

  // Resolves to the new AVD's name once it exists (and is selected), or null
  // when it was not created; the error is already shown either way.
  const createNewAvd = (): Promise<string | null> => {
    if (creatingAvd) return Promise.resolve(null);
    const trimmedName = newAvdName.trim();
    if (!isAvdNameValid(trimmedName) || !selectedSystemImage || !selectedDeviceProfile) {
      return Promise.resolve(null);
    }
    const hardwareError = avdHardwareError(sdcardSize, ramSize, dataPartitionSize);
    if (hardwareError) {
      setCreateAvdError(hardwareError);
      return Promise.resolve(null);
    }
    setCreateAvdError(null);
    setCreatingAvd(true);
    const sdcard = optionalSize(sdcardSize);
    const ram = optionalSize(ramSize);
    const data = optionalSize(dataPartitionSize);
    return api
      .createAvd({
        name: trimmedName,
        systemImage: selectedSystemImage,
        deviceProfile: selectedDeviceProfile,
        ...(sdcard ? { sdcardSize: sdcard } : {}),
        ...(ram ? { ramSize: ram } : {}),
        ...(data ? { dataPartitionSize: data } : {}),
        ...(hostQuery ? { hostId: hostQuery } : {}),
      })
      .then((created) => {
        const warning = created.warning ?? null;
        setNewAvdOpen(false);
        setNewAvdName("");
        setSdcardSize("");
        setRamSize("");
        setDataPartitionSize("");
        setAvdName(trimmedName);
        return api
          .listAvds(hostQuery)
          .then(({ avds: list }) => {
            setAvds(list);
            setAvdsLoaded(true);
            setAvdsError(warning);
          })
          .catch((err: unknown) => {
            const refresh =
              err instanceof ApiError ? err.message : "Could not refresh the AVD list";
            setAvdsError(warning ? `${warning} ${refresh}` : refresh);
          })
          .then(() => trimmedName);
      })
      .catch((err: unknown) => {
        setCreateAvdError(err instanceof ApiError ? err.message : "Could not create this AVD");
        return null;
      })
      .finally(() => setCreatingAvd(false));
  };

  // Compact's one Create: a new AVD first, when that is what is picked. Once
  // it exists it is the selection, so a device that then fails to create is
  // retried on its own, not with a second AVD.
  const submitCompact = () => {
    if (creating || creatingAvd) return;
    if (!newAvdOpen) {
      createAndroid(avdName);
      return;
    }
    void createNewAvd().then((made) => {
      if (made) createAndroid(made);
    });
  };

  if (compact && effectiveCreatePlatform === "android") {
    const toggleMore = (event: MouseEvent) => {
      // Controlled: the summary's default toggle would fight the `open` prop.
      event.preventDefault();
      setMoreOpen((open) => !open);
    };
    const pickAvd = (value: string) => {
      if (value === NEW_AVD) {
        setNewAvdOpen(true);
        return;
      }
      setNewAvdOpen(false);
      setAvdName(value);
    };
    const canCreate =
      !creating &&
      !creatingAvd &&
      (newAvdOpen
        ? isAvdNameValid(newAvdName.trim()) && Boolean(selectedSystemImage && selectedDeviceProfile)
        : Boolean(avdName.trim()));
    const settingsLink = (text: string) => (
      <button type="button" className="emulator-create-link" onClick={onOpenSettings}>
        {text}
      </button>
    );
    return (
      <section
        ref={compactRootRef}
        tabIndex={-1}
        className="emulator-create-flow"
        aria-label="Create an emulator"
      >
        <div className="create-modal-body">
          {showHostPicker && (
            <CompactField label="Host" hint={emulatorReason ?? undefined}>
              <Dropdown
                ariaLabel="Host"
                options={hostOptions}
                value={effectiveHostId}
                onChange={setCreateHostId}
              />
            </CompactField>
          )}
          {!showHostPicker && emulatorReason && (
            <p className="create-modal-field-hint" role="note">
              {emulatorReason}
            </p>
          )}
          {!avdsLoaded ? (
            <div className="settings-readonly-value">Loading virtual devices…</div>
          ) : (
            <CompactField
              label="Virtual device"
              hint={
                newAvdOpen ? undefined : `An Android virtual device (AVD) on ${androidHostLabel}.`
              }
            >
              <Dropdown
                ariaLabel="Virtual device"
                options={[
                  ...avds.map((n) => ({ value: n, label: n })),
                  { value: NEW_AVD, label: "＋ New virtual device…" },
                ]}
                value={newAvdOpen ? NEW_AVD : avdName}
                onChange={pickAvd}
              />
            </CompactField>
          )}
          {avdsError && <ErrorText>{avdsError}</ErrorText>}

          {newAvdOpen && (
            <>
              <CompactField
                input
                label="New virtual device name"
                hint="Letters, digits, periods, underscores, and hyphens only."
              >
                <input
                  aria-label="New virtual device name"
                  placeholder="Pixel_8_API_35"
                  value={newAvdName}
                  onChange={(e) => setNewAvdName(e.target.value)}
                  aria-invalid={avdNameError !== null}
                />
              </CompactField>
              {avdNameError !== null && <ErrorText>{avdNameError}</ErrorText>}
              {!provisioningLoaded && (
                <div className="settings-readonly-value">
                  Loading system images and device profiles…
                </div>
              )}
              {provisioningLoaded && systemImages.length > 0 && (
                <CompactField
                  label="System image"
                  hint={<>None you want? {settingsLink("Install images in Settings")}.</>}
                >
                  <Dropdown
                    ariaLabel="System image"
                    options={systemImages.map((img) => ({
                      value: img.packagePath,
                      label: describeSystemImage(img),
                    }))}
                    value={selectedSystemImage}
                    onChange={setSelectedSystemImage}
                  />
                </CompactField>
              )}
              {provisioningLoaded && !createAvdError && systemImages.length === 0 && (
                <div className="create-modal-field-hint" role="note">
                  No system images installed. {settingsLink("Install one in Settings")}.
                </div>
              )}
              {provisioningLoaded && deviceProfiles.length > 0 && (
                <CompactField label="Device profile">
                  <Dropdown
                    ariaLabel="Device profile"
                    options={deviceProfiles.map((p) => ({ value: p, label: p }))}
                    value={selectedDeviceProfile}
                    onChange={setSelectedDeviceProfile}
                  />
                </CompactField>
              )}
              {provisioningLoaded && !createAvdError && deviceProfiles.length === 0 && (
                <div className="create-modal-field-hint">
                  No device profiles found. Check the Android SDK command-line tools installation.
                </div>
              )}
              <details className="emulator-create-more" open={moreOpen}>
                <summary onClick={toggleMore}>More options</summary>
                {moreOpen && (
                  <div className="emulator-create-more-fields">
                    <CompactField input label="RAM" hint="Megabytes, or a size like 2G.">
                      <input
                        aria-label="RAM"
                        placeholder="2048"
                        value={ramSize}
                        onChange={(e) => setRamSize(e.target.value)}
                      />
                    </CompactField>
                    <CompactField input label="SD card" hint="A size like 2048M or 2G.">
                      <input
                        aria-label="SD card size"
                        placeholder="2048M"
                        value={sdcardSize}
                        onChange={(e) => setSdcardSize(e.target.value)}
                      />
                    </CompactField>
                    <CompactField input label="Data partition" hint="A size like 6G or 800M.">
                      <input
                        aria-label="Data partition"
                        placeholder="6G"
                        value={dataPartitionSize}
                        onChange={(e) => setDataPartitionSize(e.target.value)}
                      />
                    </CompactField>
                  </div>
                )}
              </details>
              {createAvdError && <ErrorText>{createAvdError}</ErrorText>}
            </>
          )}

          <CompactField input label="Name" hint="Optional. Defaults to the virtual device name.">
            <input
              aria-label="Name"
              placeholder={defaultName}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && canCreate) submitCompact();
              }}
            />
          </CompactField>
          <label className="emulator-create-show">
            <input
              type="checkbox"
              checked={showScreen}
              onChange={(e) => setShowScreen(e.target.checked)}
            />
            Show its screen here
          </label>
          {createError && <ErrorText>{createError}</ErrorText>}
        </div>

        <div className="create-modal-footer">
          <span className="create-modal-footer-hint">
            Image installs and emulator settings are in {settingsLink("Settings")}.
          </span>
          <button type="button" className="create-modal-cancel" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="create-modal-submit"
            onClick={submitCompact}
            disabled={!canCreate}
          >
            {creatingAvd ? "Creating AVD…" : creating ? "Creating…" : "Create"}
          </button>
        </div>
      </section>
    );
  }

  return (
    <div style={{ marginTop: 10 }}>
      {(showHostPicker || singleRemoteIosHost) && (
        <Row
          label="Host"
          desc={
            effectiveCreatePlatform === "ios"
              ? "The machine that runs this simulator. The simulator list below is from this machine."
              : "The machine that runs this emulator. The virtual devices below are this machine's own."
          }
        >
          {singleRemoteIosHost ? (
            <div className="settings-readonly-value">{singleRemoteIosHost.name}</div>
          ) : (
            <Dropdown
              ariaLabel="Host"
              options={hostOptions}
              value={effectiveHostId}
              onChange={setCreateHostId}
            />
          )}
        </Row>
      )}
      {emulatorReason && (
        <div role="note" style={{ fontSize: "0.71875rem", color: "var(--dim)", marginTop: 4 }}>
          {emulatorReason}
        </div>
      )}
      {effectiveCreatePlatform === "ios" ? (
        <>
          {!simulatorsLoaded && (
            <div className="settings-readonly-value" style={{ marginTop: 4 }}>
              Loading simulators…
            </div>
          )}
          {simulatorsLoaded && simulators.length > 0 && (
            <Row
              label="Simulator"
              desc={
                effectiveHostId === LOCAL_HOST_ID
                  ? "An available iOS Simulator on this machine."
                  : `An available iOS Simulator on ${iosHosts.find((h) => h.hostId === effectiveHostId)?.name ?? "the selected machine"}.`
              }
            >
              <SimulatorPicker
                simulators={simulators}
                activeUdids={activeIosUdids}
                value={selectedSimulatorUdid}
                onChange={setSimulatorUdid}
              />
            </Row>
          )}
          {simulatorsLoaded && !simulatorsError && simulators.length === 0 && (
            <div style={{ fontSize: "0.71875rem", color: "var(--dim)", marginTop: 4 }}>
              No iOS simulators available on this machine.
            </div>
          )}
          {simulatorsError && <ErrorText style={{ marginTop: 8 }}>{simulatorsError}</ErrorText>}
          <NewSimulatorForm
            hostId={effectiveHostId}
            onCreated={(created) => {
              const next = [...simulators.filter((s) => s.udid !== created.udid), created];
              setSimulators(next);
              setSimulatorsLoaded(true);
              setSimulatorsError(null);
              setSimulatorUdid(created.udid);
              onSimulatorsLoaded(effectiveHostId, Object.fromEntries(next.map((s) => [s.udid, s])));
            }}
          />
        </>
      ) : (
        <>
          {!avdsLoaded && (
            <div className="settings-readonly-value" style={{ marginTop: 4 }}>
              Loading AVDs…
            </div>
          )}
          {avdsLoaded && avds.length > 0 && (
            <Row
              label="Virtual device"
              desc={`An Android virtual device (AVD) on ${androidHostLabel}.`}
            >
              <Dropdown
                options={avds.map((n) => ({ value: n, label: n }))}
                value={avdName}
                onChange={setAvdName}
              />
            </Row>
          )}
          {avdsLoaded && !avdsError && avds.length === 0 && !newAvdOpen && (
            <div style={{ fontSize: "0.71875rem", color: "var(--dim)", marginTop: 4 }}>
              No virtual devices on {androidHostLabel} yet. Create one below.
            </div>
          )}
          {avdsError && <ErrorText style={{ marginTop: 8 }}>{avdsError}</ErrorText>}

          <div style={{ marginTop: 8 }}>
            <SecondaryButton onClick={() => setNewAvdOpen((open) => !open)}>
              {newAvdOpen ? "Cancel new AVD" : "+ New AVD"}
            </SecondaryButton>
          </div>

          {newAvdOpen && (
            <div style={{ marginTop: 10 }}>
              <Row
                label="New virtual device name"
                desc="Letters, digits, periods, underscores, and hyphens only."
              >
                <TextInput
                  style={{ width: 220 }}
                  aria-label="New virtual device name"
                  placeholder="Pixel_8_API_35"
                  value={newAvdName}
                  onChange={(e) => setNewAvdName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submitCreateAvd();
                  }}
                  aria-invalid={avdNameError !== null}
                />
              </Row>
              {avdNameError !== null && (
                <ErrorText style={{ marginTop: 4 }}>{avdNameError}</ErrorText>
              )}
              {!provisioningLoaded && (
                <div className="settings-readonly-value" style={{ marginTop: 4 }}>
                  Loading system images and device profiles…
                </div>
              )}
              {provisioningLoaded && systemImages.length > 0 && (
                <Row label="System image" desc="An Android system image installed on this machine.">
                  <Dropdown
                    options={systemImages.map((img) => ({
                      value: img.packagePath,
                      label: describeSystemImage(img),
                    }))}
                    value={selectedSystemImage}
                    onChange={setSelectedSystemImage}
                  />
                </Row>
              )}
              {provisioningLoaded && !createAvdError && systemImages.length === 0 && (
                <div style={{ fontSize: "0.71875rem", color: "var(--dim)", marginTop: 4 }}>
                  No system images installed. Install one under "SDK system images" below.
                </div>
              )}
              {provisioningLoaded && deviceProfiles.length > 0 && (
                <Row label="Device profile" desc="The hardware to emulate.">
                  <Dropdown
                    options={deviceProfiles.map((p) => ({ value: p, label: p }))}
                    value={selectedDeviceProfile}
                    onChange={setSelectedDeviceProfile}
                  />
                </Row>
              )}
              {provisioningLoaded && !createAvdError && deviceProfiles.length === 0 && (
                <div style={{ fontSize: "0.71875rem", color: "var(--dim)", marginTop: 4 }}>
                  No device profiles found. Check the Android SDK command-line tools installation.
                </div>
              )}
              <Row
                label="SD card"
                desc="Optional. A size like 2048M or 2G. Blank keeps the SDK default."
              >
                <TextInput
                  style={{ width: 160 }}
                  aria-label="SD card size"
                  placeholder="2048M"
                  value={sdcardSize}
                  onChange={(e) => setSdcardSize(e.target.value)}
                />
              </Row>
              <Row label="RAM" desc="Optional. Megabytes, or a size like 2048M or 2G.">
                <TextInput
                  style={{ width: 160 }}
                  aria-label="RAM"
                  placeholder="2048"
                  value={ramSize}
                  onChange={(e) => setRamSize(e.target.value)}
                />
              </Row>
              <Row
                label="Data partition"
                desc="Optional. A size like 6G or 800M. Blank keeps the SDK default."
              >
                <TextInput
                  style={{ width: 160 }}
                  aria-label="Data partition"
                  placeholder="6G"
                  value={dataPartitionSize}
                  onChange={(e) => setDataPartitionSize(e.target.value)}
                />
              </Row>
              <div style={{ marginTop: 8 }}>
                <SecondaryButton
                  onClick={submitCreateAvd}
                  disabled={
                    creatingAvd ||
                    !isAvdNameValid(newAvdName.trim()) ||
                    !selectedSystemImage ||
                    !selectedDeviceProfile
                  }
                >
                  {creatingAvd ? "Creating AVD…" : "Create AVD"}
                </SecondaryButton>
              </div>
              {createAvdError && <ErrorText style={{ marginTop: 8 }}>{createAvdError}</ErrorText>}
            </div>
          )}
        </>
      )}

      <div style={{ marginTop: 14 }}>
        <Row
          label="Name"
          desc={
            effectiveCreatePlatform === "ios"
              ? "Optional. Defaults to the simulator name."
              : "Optional. Defaults to the virtual device name."
          }
        >
          <TextInput
            style={{ width: 220 }}
            aria-label="Name"
            placeholder={defaultName}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitCreate();
            }}
          />
        </Row>
      </div>
      <div style={{ marginTop: 8 }}>
        <SecondaryButton
          onClick={submitCreate}
          disabled={
            effectiveCreatePlatform === "ios"
              ? creating ||
                !simulatorsLoaded ||
                Boolean(simulatorsError) ||
                !selectedSimulatorUdid ||
                activeIosUdids.has(selectedSimulatorUdid)
              : creating || !avdName.trim()
          }
        >
          {creating ? "Creating…" : "Create"}
        </SecondaryButton>
      </div>
      {createError && <ErrorText style={{ marginTop: 8 }}>{createError}</ErrorText>}
    </div>
  );
}

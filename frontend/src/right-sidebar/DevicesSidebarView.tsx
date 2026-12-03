import { useContext, useEffect, useRef } from "react";
import { EmptyState, EmptyStateActions, EmptyStateBody, EmptyStateNote } from "../ui/EmptyState.js";
import { ExternalLinkIcon, PlusIcon } from "../ui/icons.js";
import type { KebabMenuItem } from "../ui/KebabMenu.js";
import { SidebarDevices } from "../SidebarDevices.js";
import { DevicePane } from "../DevicePane.js";
import { deviceDotClass } from "../deviceStatus.js";
import { useDashboardStore } from "../store/index.js";
import { usePhoneBackStack } from "../hooks/usePhoneBackStack.js";
import { SidebarHeader } from "./SidebarHeader.js";
import { SidebarPhoneContext } from "./sidebarToolbarSlot.js";
import { PairDeviceFlow } from "./PairDeviceFlow.js";
import { addDeviceActions, addDeviceMenuItems, usePairedDevice } from "./devicesViewActions.js";
import { VIEW_TITLES } from "./viewTitles.js";
import type { HostGlobalViewProps } from "./views.js";

// The right sidebar's Devices view: the device list with start, stop and open,
// and the one place to add a device (#3744). Host-global (the registry marks
// it `hostGlobal`), so it gets no project id. The list, its polling and its
// error handling are SidebarDevices, not a second copy. The phone navigator
// shows this same view.
//
// What it shows is the store's `devicesView` mode, not local state, so a rail
// switch or a fold crossing tiers does not drop a pairing in progress or the
// device on screen. Each mode is one branch below; a new mode (an emulator
// form, #3749) adds one:
//
// - "list": the devices, with the ＋ menu to add one.
// - "pair" (#3744): pairing a phone inline.
// - "screen" (#3748): one device's screen, streamed by DevicePane's own code
//   in its compact variant, with ← back to the list and a pop-out to a grid
//   pane. `actions.onOpenDevice` decides where a device opens
//   (deviceOpenTarget): a portrait device shows here, a landscape one opens
//   as a pane. So does a successful pairing, which opens the new device.
//
// Leaving the view (another rail view, closing the sidebar) unmounts the
// screen, which closes its stream; coming back in screen mode reconnects.
const ADD_LABEL = "Add a device";

export function DevicesSidebarView({ actions, paneDeviceIds }: HostGlobalViewProps) {
  const phone = useContext(SidebarPhoneContext);
  const devicesView = useDashboardStore((s) => s.devicesView);
  const setDevicesView = useDashboardStore((s) => s.setDevicesView);
  const paired = usePairedDevice(actions);
  const overflow: KebabMenuItem[] = [
    {
      key: "manage",
      label: "Manage devices…",
      onClick: () => actions.onOpenSettings("devices"),
      opensOverlay: true,
    },
  ];
  // ← and Cancel unmount the flow or the screen, which had focus; it goes back
  // to the ＋ rather than falling to <body>. The ＋ is portaled into the
  // drawer's header row, so it is found by its name, after the list renders.
  const refocusAdd = useRef(false);
  const toList = () => {
    refocusAdd.current = true;
    setDevicesView({ mode: "list" });
  };
  useEffect(() => {
    if (devicesView.mode !== "list" || !refocusAdd.current) return;
    refocusAdd.current = false;
    // Scoped to the sidebar toolbars, where the view's header actions live;
    // ADD_LABEL is the same constant the ＋ is given below.
    document
      .querySelector<HTMLElement>(`.right-sidebar-toolbar button[aria-label="${ADD_LABEL}"]`)
      ?.focus();
  }, [devicesView.mode]);

  const screenId = devicesView.mode === "screen" ? devicesView.deviceId : null;
  // Primitives, not the row: the devices poll replaces every row object each
  // tick, and the screen must not re-render for that.
  const known = useDashboardStore((s) => s.devices.some((d) => d.id === screenId));
  const devicesLoaded = useDashboardStore((s) => s.devicesLoaded);
  // Falls back to the list, derived here rather than corrected in an effect:
  // a persisted screen whose device was deleted (only once the list has
  // loaded, or every reload would drop it), or one that now has a grid pane —
  // one stream per device, so a restored layout's pane wins
  // (useLeaveStaleDeviceScreen then clears the stored mode for good). Before
  // the first layout restore (paneDeviceIds null) a restored pane of this
  // device would replace the stream a moment after it opened, so the list
  // shows until then: a safe place to be if the restore never reports.
  const showScreen =
    screenId !== null &&
    !(devicesLoaded && !known) &&
    paneDeviceIds !== null &&
    !paneDeviceIds?.has(screenId);

  if (devicesView.mode === "pair") {
    return (
      <div className="devices-sidebar-view">
        <SidebarHeader label="Pair a phone" onBack={toList} overflow={overflow} />
        <PairDeviceFlow ownPhone={paired.ownPhone} onDone={paired.onDone} onCancel={toList} />
      </div>
    );
  }

  if (showScreen) {
    return (
      <DeviceScreen
        deviceId={screenId}
        actions={actions}
        phone={phone}
        overflow={overflow}
        onBack={toList}
      />
    );
  }

  return (
    <div className="devices-sidebar-view">
      <SidebarHeader
        label={VIEW_TITLES.devices}
        actions={[
          {
            key: "add",
            label: ADD_LABEL,
            icon: PlusIcon,
            menu: addDeviceMenuItems(actions),
          },
        ]}
        overflow={overflow}
      />
      <SidebarDevices
        showHeader={false}
        onOpenDevice={actions.onOpenDevice}
        highlightId={paired.highlightId}
        paneDeviceIds={paneDeviceIds ?? undefined}
        // Dragging a row into the grid pops it out there; the phone has no grid.
        draggable={!phone}
        empty={<DevicesEmptyState actions={actions} />}
        loadFailed={<EmptyStateNote>Couldn't load devices.</EmptyStateNote>}
      />
    </div>
  );
}

function DevicesEmptyState({ actions }: HostGlobalViewProps) {
  // The ＋ menu's first two entries, as buttons: an iOS simulator needs a Mac
  // host, so it stays in the menu.
  const [pair, emulator] = addDeviceActions(actions);
  return (
    <EmptyState className="devices-empty">
      <EmptyStateBody>
        No devices yet. Pair your phone or create an emulator to see its screen here.
      </EmptyStateBody>
      <EmptyStateActions>
        <button type="button" className="ui-empty-state-btn-primary" onClick={pair.run}>
          {pair.label}
        </button>
        <button type="button" className="ui-empty-state-btn-secondary" onClick={emulator.run}>
          {emulator.label}
        </button>
      </EmptyStateActions>
    </EmptyState>
  );
}

function DeviceScreen({
  deviceId,
  actions,
  phone,
  overflow,
  onBack,
}: {
  deviceId: number;
  actions: HostGlobalViewProps["actions"];
  phone: boolean;
  overflow: KebabMenuItem[];
  onBack: () => void;
}) {
  const name = useDashboardStore((s) => {
    const d = s.devices.find((row) => row.id === deviceId);
    return d ? d.name || d.avdName || d.serial || "Device" : "Device";
  });
  const platform = useDashboardStore((s) => s.devices.find((d) => d.id === deviceId)?.platform);
  const dotClass = useDashboardStore((s) => {
    const d = s.devices.find((row) => row.id === deviceId);
    return d ? deviceDotClass(d) : "";
  });
  // On the phone the back gesture leaves the screen for the list first, the
  // way it leaves a task's detail, and only then the view. This entry is on
  // top of the view's own because RightSidebar renders that one (its
  // PhoneBackEntry) as an earlier sibling of the panel holding this view, and
  // effects run in tree order. usePhoneBackStack reads the latest onBack.
  usePhoneBackStack(phone, onBack);
  // The phone has no grid to pop out to: its screen is the navigator's view.
  const popOut = phone
    ? undefined
    : () => {
        const device = useDashboardStore.getState().devices.find((d) => d.id === deviceId);
        if (device) actions.onPopOutDevice(device);
      };
  return (
    <div className="devices-sidebar-view devices-screen-view rs-fill">
      <SidebarHeader
        label={VIEW_TITLES.devices}
        onBack={onBack}
        backLabel="Back to devices"
        context={
          <span className="devices-screen-title">
            <span className="devices-screen-name">{name}</span>
            {dotClass && <span className={`settings-status-dot ${dotClass}`} aria-hidden="true" />}
          </span>
        }
        actions={
          popOut
            ? [
                {
                  key: "pop-out",
                  label: "Pop out to a pane",
                  icon: ExternalLinkIcon,
                  onClick: popOut,
                },
              ]
            : []
        }
        overflow={overflow}
      />
      {/* Keyed by the device: a different device is a fresh stream. */}
      <DevicePane
        key={deviceId}
        params={{ deviceId, platform }}
        variant="compact"
        onPopOut={popOut}
      />
    </div>
  );
}

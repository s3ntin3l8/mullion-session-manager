import { useEffect, useRef } from "react";
import { EmptyState, EmptyStateActions, EmptyStateBody, EmptyStateNote } from "../ui/EmptyState.js";
import { PlusIcon } from "../ui/icons.js";
import type { KebabMenuItem } from "../ui/KebabMenu.js";
import { useDashboardStore } from "../store/index.js";
import { SidebarDevices } from "../SidebarDevices.js";
import { SidebarHeader } from "./SidebarHeader.js";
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
// switch or a fold crossing tiers does not drop a pairing in progress. Each
// mode is one branch below; a new mode (an emulator form, #3749; a device's
// screen, #3748) adds one.
//
// Opening a device's screen is `actions.onOpenDevice`: a grid pane, as it has
// always been.
const ADD_LABEL = "Add a device";

export function DevicesSidebarView({ actions }: HostGlobalViewProps) {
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
  // ← and Cancel unmount the flow, which had focus; it goes back to the ＋
  // that opened it rather than falling to <body>. The ＋ is portaled into the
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

  if (devicesView.mode === "pair") {
    return (
      <div className="devices-sidebar-view">
        <SidebarHeader label="Pair a phone" onBack={toList} overflow={overflow} />
        <PairDeviceFlow ownPhone={paired.ownPhone} onDone={paired.onDone} onCancel={toList} />
      </div>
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

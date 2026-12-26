import { useMemo, useState } from "react";
import { usePolling } from "../hooks/usePolling.js";
import { useDashboardStore } from "../store/index.js";
import type { ResolvedTaskMasterConfig } from "../../../src/shared/types.js";
import { BottomSheet } from "../ui/BottomSheet.js";
import { TaskSlotsPanel } from "./TaskSlotsControl.js";
import { useSlotsConfig } from "./useSlotsConfig.js";
import {
  computeHostSlots,
  countTaskSlots,
  hostDot,
  hostReasons,
  hostStatusText,
  shownHostDots,
  type HostDot,
} from "./taskSlots.js";

const HOST_REFRESH_MS = 60_000;

/**
 * The first control of the phone's Tasks row (#4386): a dot per host and the
 * worker slots, or what is wrong. It opens the slots panel in a sheet. While
 * Task Master is off (or its settings have not loaded) the sheet has nothing to
 * show, so it is only the dots and "Hosts".
 */
export function PhoneHostStatus({
  covered,
  onPickHost,
  onOpenHostSettings,
}: {
  /** A sidebar view, the Inbox or Settings is over the board: nothing is polled. */
  covered: boolean;
  onPickHost?: (hostId: string) => void;
  onOpenHostSettings?: () => void;
}) {
  const config = useSlotsConfig();
  const hosts = useDashboardStore((s) => s.hosts);
  const [sheetOpen, setSheetOpen] = useState(false);
  // Also closes it under a covering view, which would leave its 15s poll running.
  if (sheetOpen && (covered || !config)) setSheetOpen(false);

  // The time the readings are aged against: moves with each refresh, failed ones too.
  const [now, setNow] = useState(() => Date.now());
  usePolling(
    (isCancelled) => {
      void useDashboardStore
        .getState()
        .refreshHosts()
        .catch(() => undefined)
        .then(() => {
          if (!isCancelled()) setNow(Date.now());
        });
    },
    HOST_REFRESH_MS,
    // The open sheet refreshes the hosts itself, more often.
    { enabled: !covered && !sheetOpen, pauseWhenHidden: true },
  );
  const dots = useMemo(() => computeHostSlots([], hosts ?? [], now).map(hostDot), [hosts, now]);

  if (!config) {
    return (
      <div
        className="task-host-status"
        role="img"
        aria-label={["Hosts", ...hostReasons(dots)].join(", ")}
      >
        <HostDots dots={dots} />
        <span className="task-host-status-text">Hosts</span>
      </div>
    );
  }
  const close = () => setSheetOpen(false);
  return (
    <>
      <SlotsStatusButton config={config} dots={dots} onOpen={() => setSheetOpen(true)} />
      <BottomSheet
        open={sheetOpen}
        onClose={close}
        label="Worker slots"
        closeLabel="Close worker slots"
        title="Worker slots"
        sheetClassName="tasks-phone-filter-sheet task-slots-sheet"
        backStack
        portal={false}
      >
        <div className="tasks-phone-filter-body">
          <TaskSlotsPanel
            config={config}
            onPickHost={onPickHost}
            onOpenHostSettings={onOpenHostSettings}
            close={close}
          />
        </div>
      </BottomSheet>
    </>
  );
}

function SlotsStatusButton({
  config,
  dots,
  onOpen,
}: {
  config: ResolvedTaskMasterConfig;
  dots: HostDot[];
  onOpen: () => void;
}) {
  const tasks = useDashboardStore((s) => s.tasks);
  const { used, max, waitingForHost } = useMemo(
    () => countTaskSlots(tasks, config),
    [tasks, config],
  );
  const text = hostStatusText(dots, {
    autoClaimPaused: config.autoClaimPaused,
    waitingForHost,
  });
  const full = used >= max;
  const reasons = hostReasons(dots);
  // The visible words come first, in the order they are drawn (WCAG 2.5.3).
  const name = [
    `${used}/${max} ${text ?? "slots"}`,
    text ? "slots" : null,
    full ? "every worker slot is in use" : null,
    // The warning colour's other cause, when an earlier text took its place.
    waitingForHost && text !== "Waiting for a host" ? "a task is waiting for a host slot" : null,
    // A host's entry the visible text already said is not said twice.
    ...reasons.filter((r) => r !== text),
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <button
      type="button"
      className={`task-host-status task-slots-phone-btn${full || waitingForHost ? " task-slots--warn" : ""}`}
      aria-haspopup="dialog"
      aria-label={name}
      onClick={onOpen}
    >
      <HostDots dots={dots} />
      {/* The spaces keep the words apart in the text; a flex row draws none. */}
      <span className="task-slots-count">
        {used}/{max}
      </span>{" "}
      {text ? (
        <span className="task-host-status-text">{text}</span>
      ) : (
        <>
          <span className="task-host-status-text">slots</span>
          <span className="task-slots-bar" aria-hidden="true">
            <i style={{ width: `${Math.min(100, (used / max) * 100)}%` }} />
          </span>
        </>
      )}
    </button>
  );
}

function HostDots({ dots }: { dots: HostDot[] }) {
  const shown = shownHostDots(dots);
  return (
    // "+N" is drawn by CSS, so it is not visible text the accessible name has to carry.
    <span
      className="task-host-dots"
      aria-hidden="true"
      data-more={dots.length > shown.length ? `+${dots.length - shown.length}` : undefined}
    >
      {shown.map((d) => (
        <i key={d.id} className={`task-host-dot task-host-dot--${d.tone}`} />
      ))}
    </span>
  );
}

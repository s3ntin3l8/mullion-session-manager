import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Task } from "../api/index.js";
import type { ResolvedTaskMasterConfig } from "../../../src/shared/types.js";
import { HostStatusLabel } from "../HostStatusLabel.js";
import { useOpenTask } from "../hooks/useOpenTask.js";
import { usePolling } from "../hooks/usePolling.js";
import { BURST_WORD } from "../lib/hostStatusWords.js";
import { useDashboardStore } from "../store/index.js";
import { resolveTaskMaster } from "../taskConfig.js";
import { BottomSheet } from "../ui/BottomSheet.js";
import { FilterPopover } from "./FilterPopover.js";
import { computeTaskSlots, countTaskSlots } from "./taskSlots.js";
import type { HostSlots, MeterValue } from "./taskSlots.js";

const HOST_REFRESH_MS = 15_000;
const CPU_TITLE =
  "The 1-minute load average per CPU core. Over 100% means work is queuing for the CPU.";

/**
 * The board's "5/9 slots" button and the panel behind it: which hosts hold the
 * worker slots, how busy they are, and what is waiting. It reads the store
 * itself, not the board's filtered tasks, so no filter changes it. A popover on
 * the filter row, a bottom sheet on the phone. Absent while Task Master is off
 * (or its config has not loaded, when the maximum would be a guess).
 */
export function TaskSlotsControl({
  phone,
  onPickHost,
}: {
  phone: boolean;
  /** Narrow the board to one host. Unset = there is no host filter to set. */
  onPickHost?: (hostId: string) => void;
}) {
  const { enabled, settings, env } = useDashboardStore(
    useShallow((s) => ({
      enabled: s.taskMasterEnabled,
      settings: s.settings.taskMaster,
      env: s.taskMasterEnv,
    })),
  );
  const config = useMemo(
    () => (enabled && settings && env ? resolveTaskMaster(settings, env) : null),
    [enabled, settings, env],
  );
  if (!config) return null;
  return <SlotsButton config={config} phone={phone} onPickHost={onPickHost} />;
}

function SlotsButton({
  config,
  phone,
  onPickHost,
}: {
  config: ResolvedTaskMasterConfig;
  phone: boolean;
  onPickHost?: (hostId: string) => void;
}) {
  const [sheetOpen, setSheetOpen] = useState(false);
  const tasks = useDashboardStore((s) => s.tasks);
  const { used, max, waitingForHost } = useMemo(
    () => countTaskSlots(tasks, config),
    [tasks, config],
  );
  const full = used >= max;
  const tone = full || waitingForHost ? " task-slots--warn" : "";
  // It starts with the visible text, then says in words what the colour means.
  const name = [
    `${used}/${max} slots${config.autoClaimPaused ? " paused" : ""}`,
    full ? "every worker slot is in use" : null,
    waitingForHost ? "a task is waiting for a host slot" : null,
  ]
    .filter(Boolean)
    .join(", ");
  const label = (
    <>
      <span className="task-slots-count">
        {used}/{max}
        <span className="task-slots-word"> slots</span>
      </span>
      <span className="task-slots-bar" aria-hidden="true">
        <i style={{ width: `${Math.min(100, (used / max) * 100)}%` }} />
      </span>
      {config.autoClaimPaused && <span className="task-slots-paused"> paused</span>}
    </>
  );

  if (!phone) {
    return (
      <FilterPopover
        ariaLabel="Worker slots"
        buttonLabel={name}
        label={label}
        className={`task-slots${tone}`}
      >
        {(close) => <TaskSlotsPanel config={config} onPickHost={onPickHost} close={close} />}
      </FilterPopover>
    );
  }
  const close = () => setSheetOpen(false);
  return (
    <>
      <button
        type="button"
        className={`task-slots-phone-btn${tone}`}
        aria-haspopup="dialog"
        aria-label={name}
        onClick={() => setSheetOpen(true)}
      >
        {label}
      </button>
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
          <TaskSlotsPanel config={config} onPickHost={onPickHost} close={close} />
        </div>
      </BottomSheet>
    </>
  );
}

/** The panel's content. Mounted only while it is open, which is what bounds the polling. */
function TaskSlotsPanel({
  config,
  onPickHost,
  close,
}: {
  config: ResolvedTaskMasterConfig;
  onPickHost?: (hostId: string) => void;
  close: () => void;
}) {
  const { tasks, hosts } = useDashboardStore(
    useShallow((s) => ({ tasks: s.tasks, hosts: s.hosts })),
  );
  const openTask = useOpenTask();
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
    { pauseWhenHidden: true },
  );
  const slots = useMemo(
    () => computeTaskSlots(tasks, hosts, config, now),
    [tasks, hosts, config, now],
  );

  const onOpenTask = (task: Task) => {
    close();
    openTask(task.id);
  };

  return (
    <div className="task-slots-panel">
      <div className="task-slots-head">
        <strong>
          {slots.used} of {slots.max} slots used
        </strong>
        <span>{slots.waiting} waiting</span>
        <span>{slots.autoClaimPaused ? "Auto-claim paused" : "Auto-claim on"}</span>
      </div>
      <SlotsMeter label="All worker slots" used={slots.used} max={slots.max} />
      <ul className="task-slots-hosts" aria-label="Hosts">
        {slots.hosts.map((row) => (
          <HostRow
            key={row.host.id}
            row={row}
            onPick={
              onPickHost &&
              (() => {
                onPickHost(row.host.id);
                close();
              })
            }
            onOpenTask={onOpenTask}
          />
        ))}
        {slots.unknownHost.length > 0 && (
          <li className="task-slots-host">
            <div className="task-slots-host-head">
              <span className="task-slots-host-name">Unknown host</span>
              <span className="task-slots-host-used">{slots.unknownHost.length} used</span>
            </div>
            <TaskLinks tasks={slots.unknownHost} onOpen={onOpenTask} />
          </li>
        )}
      </ul>
      {slots.waitingTasks.length > 0 && (
        <section aria-label="Waiting">
          <div className="task-pop-h">Waiting</div>
          <ul className="task-slots-tasks">
            {slots.waitingTasks.map(({ task, reason }) => (
              <li key={task.id}>
                <TaskLink task={task} onOpen={onOpenTask} />
                <div className="task-slots-reason">{reason}</div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function HostRow({
  row,
  onPick,
  onOpenTask,
}: {
  row: HostSlots;
  onPick?: () => void;
  onOpenTask: (task: Task) => void;
}) {
  const { host, name, used, limit } = row;
  return (
    <li className="task-slots-host">
      <div className="task-slots-host-head">
        {onPick ? (
          <button
            type="button"
            className="task-slots-host-name"
            aria-label={`${name}: show only this host's tasks`}
            title="Show only this host's tasks"
            onClick={onPick}
          >
            {name}
          </button>
        ) : (
          <span className="task-slots-host-name">{name}</span>
        )}
        <HostStatusLabel host={host} />
        {host.role === "burst" && (
          <span
            className="task-slots-burst"
            title="Burst: only used when a session or task names this host, or its project allows burst hosts."
          >
            {BURST_WORD}
          </span>
        )}
        <span className="task-slots-host-used">
          {limit === null ? `${used} used, no own limit` : `${used}/${limit} slots`}
        </span>
      </div>
      {limit !== null && <SlotsMeter label={`Slots on ${name}`} used={used} max={limit} />}
      <dl className="task-slots-load">
        <LoadValue label="CPU load" title={CPU_TITLE} host={name} value={row.cpu} />
        <LoadValue label="Memory" host={name} value={row.memory} />
      </dl>
      {row.staleAge && <div className="task-slots-stale">Stale reading: {row.staleAge}</div>}
      <TaskLinks tasks={row.running} onOpen={onOpenTask} />
    </li>
  );
}

function SlotsMeter({ label, used, max }: { label: string; used: number; max: number }) {
  return (
    <span
      className={`task-slots-bar${used >= max ? " full" : ""}`}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={Math.min(used, max)}
      aria-valuetext={`${used} of ${max} used`}
    >
      <i style={{ width: `${Math.min(100, (used / max) * 100)}%` }} />
    </span>
  );
}

function LoadValue({
  label,
  title,
  host,
  value,
}: {
  label: string;
  title?: string;
  host: string;
  value: MeterValue;
}) {
  return (
    <div title={title}>
      <dt>{label}</dt>
      <dd>
        {value.percent !== null && (
          <span
            className={`task-slots-bar${value.percent >= 100 ? " full" : ""}`}
            role="meter"
            aria-label={`${label} on ${host}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={value.percent}
            aria-valuetext={value.text}
          >
            <i style={{ width: `${value.percent}%` }} />
          </span>
        )}
        <span>{value.text}</span>
      </dd>
    </div>
  );
}

function TaskLinks({ tasks, onOpen }: { tasks: Task[]; onOpen: (task: Task) => void }) {
  if (tasks.length === 0) return null;
  return (
    <ul className="task-slots-tasks">
      {tasks.map((task) => (
        <li key={task.id}>
          <TaskLink task={task} onOpen={onOpen} />
        </li>
      ))}
    </ul>
  );
}

function TaskLink({ task, onOpen }: { task: Task; onOpen: (task: Task) => void }) {
  return (
    <button
      type="button"
      className="task-slots-task"
      title={`${task.projectName}: ${task.title}`}
      onClick={() => onOpen(task)}
    >
      {task.title}
    </button>
  );
}

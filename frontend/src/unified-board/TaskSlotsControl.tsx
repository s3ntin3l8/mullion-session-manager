import { useId, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Task } from "../api/index.js";
import type { TaskWorkingPart } from "../../../src/shared/api-types/tasks.js";
import type { ResolvedTaskMasterConfig } from "../../../src/shared/types.js";
import { PART_STATE_TEXT } from "../featureBuild.js";
import { HostStatusLabel } from "../HostStatusLabel.js";
import { useOpenTask } from "../hooks/useOpenTask.js";
import { usePolling } from "../hooks/usePolling.js";
import { BURST_WORD } from "../lib/hostStatusWords.js";
import { useDashboardStore } from "../store/index.js";
import { StatsIcon } from "../ui/icons.js";
import { FilterPopover } from "./FilterPopover.js";
import { computeTaskSlots, countTaskSlots } from "./taskSlots.js";
import { useSlotsConfig } from "./useSlotsConfig.js";
import type { HostSlots, MeterValue } from "./taskSlots.js";

const HOST_REFRESH_MS = 15_000;
const CPU_LOAD_TITLE =
  "The 1-minute load average per CPU core. Over 100% means work is queuing for the CPU.";
const LOAD_TITLE =
  "The 1-minute load average per CPU core. It also counts work waiting for the CPU or the disk.";

/**
 * The board's "5/9 slots" button and the panel behind it: which hosts hold the
 * worker slots, how busy they are, and what is waiting. It reads the store
 * itself, not the board's filtered tasks, so no filter changes it. A popover on
 * the filter row, a bottom sheet on the phone. Absent while Task Master is off
 * (or its config has not loaded, when the maximum would be a guess).
 */
export function TaskSlotsControl({
  onPickHost,
  onOpenStats,
  onOpenHostSettings,
}: {
  /** Narrow the board to one host. Unset = there is no host filter to set. */
  onPickHost?: (hostId: string) => void;
  /** Open Settings → Hosts. */
  onOpenHostSettings?: () => void;
  /** Set where the toolbar has no Stats button of its own (#4484). */
  onOpenStats?: () => void;
}) {
  const config = useSlotsConfig();
  if (!config) return null;
  return (
    <SlotsButton
      config={config}
      onPickHost={onPickHost}
      onOpenStats={onOpenStats}
      onOpenHostSettings={onOpenHostSettings}
    />
  );
}

function SlotsButton({
  config,
  onPickHost,
  onOpenStats,
  onOpenHostSettings,
}: {
  config: ResolvedTaskMasterConfig;
  onPickHost?: (hostId: string) => void;
  onOpenStats?: () => void;
  onOpenHostSettings?: () => void;
}) {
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

  return (
    <FilterPopover
      ariaLabel="Worker slots"
      buttonLabel={name}
      label={label}
      className={`task-slots${tone}`}
    >
      {(close) => (
        <TaskSlotsPanel
          config={config}
          onPickHost={onPickHost}
          onOpenStats={onOpenStats}
          onOpenHostSettings={onOpenHostSettings}
          close={close}
        />
      )}
    </FilterPopover>
  );
}

/** The panel's content. Mounted only while it is open, which is what bounds the polling. */
export function TaskSlotsPanel({
  config,
  onPickHost,
  onOpenStats,
  onOpenHostSettings,
  close,
}: {
  config: ResolvedTaskMasterConfig;
  onPickHost?: (hostId: string) => void;
  onOpenStats?: () => void;
  onOpenHostSettings?: () => void;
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
      {onOpenStats && (
        <button
          type="button"
          className="task-pop-btn task-stats-btn"
          onClick={() => {
            close();
            onOpenStats();
          }}
        >
          <StatsIcon size={14} aria-hidden="true" />
          Stats
        </button>
      )}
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
            onOpenHostSettings={
              onOpenHostSettings &&
              (() => {
                close();
                onOpenHostSettings();
              })
            }
          />
        ))}
        {slots.unknownHost.length > 0 && (
          <li className="task-slots-host">
            <div className="task-slots-host-head">
              <span className="task-slots-host-name">Unknown host</span>
              <span className="task-slots-host-used">{slots.unknownUsed} used</span>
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
  onOpenHostSettings,
}: {
  row: HostSlots;
  onPick?: () => void;
  onOpenTask: (task: Task) => void;
  onOpenHostSettings?: () => void;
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
        {row.cpuFromLoad ? (
          <LoadValue label="CPU load" title={CPU_LOAD_TITLE} host={name} value={row.cpu} />
        ) : (
          <LoadValue label="CPU" host={name} value={row.cpu} />
        )}
        {row.load !== null && (
          <LoadValue
            label="Load"
            title={LOAD_TITLE}
            host={name}
            value={{ percent: null, text: row.load }}
          />
        )}
        <LoadValue label="Memory" host={name} value={row.memory} />
      </dl>
      {row.cores !== null && (
        <CoresLine text={row.cores} host={name} onOpenSettings={onOpenHostSettings} />
      )}
      {row.staleAge && <div className="task-slots-stale">Stale reading: {row.staleAge}</div>}
      <TaskLinks
        tasks={row.running}
        shares={row.taskShares}
        children={row.children}
        onOpen={onOpenTask}
      />
    </li>
  );
}

/**
 * The host's cores for tasks, and what the two words mean. A button rather than
 * a title, so it opens on touch and can hold a link.
 */
function CoresLine({
  text,
  host,
  onOpenSettings,
}: {
  text: string;
  host: string;
  onOpenSettings?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const helpId = useId();
  return (
    <div>
      <div className="task-slots-cores">
        <span>{text}</span>
        <button
          type="button"
          className="task-slots-help-btn"
          aria-label={`About cores for tasks on ${host}`}
          aria-expanded={open}
          aria-controls={open ? helpId : undefined}
          onClick={() => setOpen((v) => !v)}
        >
          ?
        </button>
      </div>
      {open && (
        <div id={helpId} className="task-slots-help">
          Guaranteed cores are always there for tasks and other background sessions. Borrowed cores
          are idle ones lent on top, and taken back when the rest of the host needs them.
          {onOpenSettings && (
            <>
              {" "}
              <button type="button" className="task-slots-help-link" onClick={onOpenSettings}>
                Settings → Hosts
              </button>
            </>
          )}
        </div>
      )}
    </div>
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

function TaskLinks({
  tasks,
  shares,
  children: parts,
  onOpen,
}: {
  tasks: Task[];
  shares?: ReadonlyMap<number, string>;
  children?: ReadonlyMap<number, TaskWorkingPart[]>;
  onOpen: (task: Task) => void;
}) {
  if (tasks.length === 0) return null;
  return (
    <ul className="task-slots-tasks">
      {tasks.map((task) => (
        <li key={task.id}>
          <TaskLink task={task} onOpen={onOpen} />
          {shares?.has(task.id) && <div className="task-slots-reason">{shares.get(task.id)}</div>}
          {task.featureMode && task.featureWorkerIdle && (
            <div className="task-slots-reason">Orchestrator waiting, no slot</div>
          )}
          {parts?.has(task.id) && (
            <>
              <div className="task-slots-reason">Running now</div>
              <ul className="task-slots-parts" aria-label={`Working parts of ${task.title}`}>
                {parts.get(task.id)!.map((part) => {
                  const state = task.featureParts?.find((p) => p.key === part.key)?.state;
                  return (
                    <li key={part.sessionId}>
                      {part.title}
                      {state && ` · ${PART_STATE_TEXT[state]}`}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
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

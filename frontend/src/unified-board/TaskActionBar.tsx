import { useState } from "react";
import { api, normalizeAgentId } from "../api/index.js";
import type { Task } from "../api/index.js";
import { useAsyncData } from "../hooks/useAsyncData.js";
import { hasRemoteHosts, hostDisplayName } from "../lib/hostBadge.js";
import { HERMES_REVIEW_OPTION, hermesReviewerAvailable } from "../settings/agentOptions.js";
import { useDashboardStore } from "../store/index.js";
import { TaskModelControls } from "../TaskModelControls.js";
import { ErrorText } from "../ui/ErrorText.js";
import { Modal } from "../ui/Modal.js";
import { Dropdown } from "../ui/primitives.js";
import { BATCH_ACTIONS, CONFIRM_ABOVE, actionTargets, sharedModelAgent } from "./taskBatch.js";
import type { BatchActionKind, BatchContext, BatchIssue } from "./taskBatch.js";
import { useTaskBatch } from "./useTaskBatch.js";
import type { BatchJob } from "./useTaskBatch.js";
import type { TaskSelection } from "./useTaskSelection.js";

type PickerKind = "worker" | "reviewer" | "model" | "host";

const PICKERS: readonly BatchActionKind[] = ["worker", "reviewer", "model", "host"];

interface Pending {
  label: string;
  job: BatchJob;
  targets: Task[];
}

/** The bar under the board while tasks are selected. */
export function TaskActionBar({
  selection,
  tasks,
  shown,
}: {
  selection: TaskSelection;
  tasks: readonly Task[];
  shown: ReadonlySet<number>;
}) {
  const projects = useDashboardStore((s) => s.projects);
  const settings = useDashboardStore((s) => s.settings);
  const hosts = useDashboardStore((s) => s.hosts);
  const taskMasterEnabled = useDashboardStore((s) => s.taskMasterEnabled);
  const batch = useTaskBatch(selection, shown);
  const [picker, setPicker] = useState<PickerKind | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);

  const selected = tasks.filter((t) => selection.ids.has(t.id));
  const count = selected.length;
  const fleet = hosts ?? [];
  const ctx: BatchContext = {
    projects,
    settings,
    taskMasterEnabled,
    multiHost: hasRemoteHosts(fleet),
  };
  const running = batch.progress !== null;
  const open = count > 0 && picker !== null ? picker : null;

  const start = ({ label, job, targets }: Pending) => {
    setPending(null);
    setPicker(null);
    void batch.run(label, job, targets, selected);
  };
  const request = (kind: BatchActionKind, job: BatchJob) => {
    const label = BATCH_ACTIONS.find((a) => a.kind === kind)!.label;
    const next = { label, job, targets: actionTargets(kind, selected, ctx) };
    if (next.targets.length === 0) return;
    if (kind === "archive" || next.targets.length > CONFIRM_ABOVE) setPending(next);
    else start(next);
  };

  return (
    <>
      {/* Mounted for the whole mode, so a change of the count is announced. */}
      {selection.selecting && (
        <span className="visually-hidden" role="status">
          {count === 1 ? "1 task selected" : `${count} tasks selected`}
          {selection.hidden > 0 && `, ${selection.hidden} hidden`}
        </span>
      )}
      {(count > 0 || running || batch.result || batch.error) && (
        <div className="task-action-bar" role="region" aria-label="Actions for selected tasks">
          {batch.progress && (
            <div className="task-action-progress">
              <span role="status">
                {batch.progress.label}: {batch.progress.finished} of {batch.progress.total}
              </span>
              <progress value={batch.progress.finished} max={batch.progress.total || 1} />
              <button
                type="button"
                className="task-pop-btn"
                disabled={batch.progress.stopping}
                onClick={batch.requestStop}
              >
                {batch.progress.stopping ? "Stopping…" : "Stop"}
              </button>
            </div>
          )}
          {batch.error && <ErrorText>{batch.error}</ErrorText>}
          {batch.result && (
            <div className="task-action-summary">
              <div className="task-action-summary-head">
                <span role="status">
                  {batch.result.done} done, {batch.result.skipped.length} skipped,{" "}
                  {batch.result.failed.length} failed
                </span>
                <button type="button" className="task-pop-btn" onClick={batch.dismiss}>
                  Dismiss
                </button>
              </div>
              <IssueList title="Failed" issues={batch.result.failed} />
              <IssueList title="Skipped" issues={batch.result.skipped} />
            </div>
          )}
          {count > 0 && (
            <div className="task-action-row">
              <span className="task-action-count">
                {count} selected
                {selection.hidden > 0 && `, ${selection.hidden} hidden`}
              </span>
              {BATCH_ACTIONS.map(({ kind, label }) => {
                const targets = actionTargets(kind, selected, ctx);
                const isPicker = PICKERS.includes(kind);
                const mixed = kind === "model" && sharedModelAgent(selected, ctx) === null;
                return (
                  <button
                    key={kind}
                    type="button"
                    className={`task-pop-btn${open === kind ? " active" : ""}`}
                    disabled={running || targets.length === 0}
                    aria-expanded={isPicker ? open === kind : undefined}
                    title={mixed ? "Offered when the tasks share one worker agent" : undefined}
                    onClick={() => {
                      if (isPicker) setPicker(open === kind ? null : (kind as PickerKind));
                      else request(kind, { kind } as BatchJob);
                    }}
                  >
                    {label} {targets.length} of {count}
                  </button>
                );
              })}
            </div>
          )}
          {open && !running && (
            <BatchPicker
              key={open}
              kind={open}
              targets={actionTargets(open, selected, ctx)}
              modelAgent={sharedModelAgent(selected, ctx)}
              ctx={ctx}
              hosts={fleet}
              onPick={(job) => request(open, job)}
            />
          )}
        </div>
      )}
      {pending && (
        <Modal
          onClose={() => setPending(null)}
          title={`${pending.label}: ${pending.targets.length} ${pending.targets.length === 1 ? "task" : "tasks"}?`}
          footer={
            <>
              <button className="create-modal-cancel" onClick={() => setPending(null)}>
                Cancel
              </button>
              <button className="create-modal-submit" onClick={() => start(pending)}>
                {pending.label} {pending.targets.length}
              </button>
            </>
          }
        >
          <p className="create-modal-field-hint">
            This applies to {pending.targets.length} of the {count} selected tasks.
          </p>
        </Modal>
      )}
    </>
  );
}

function IssueList({ title, issues }: { title: string; issues: BatchIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <ul className="task-action-issues" aria-label={title}>
      {issues.map((issue) => (
        <li key={issue.taskId}>
          <span className="task-action-issue-task">{issue.label}</span>: {issue.message}
        </li>
      ))}
    </ul>
  );
}

const CHOOSE = "__choose";

function BatchPicker({
  kind,
  targets,
  modelAgent,
  ctx,
  hosts,
  onPick,
}: {
  kind: PickerKind;
  targets: Task[];
  modelAgent: string | null;
  ctx: BatchContext;
  hosts: NonNullable<ReturnType<typeof useDashboardStore.getState>["hosts"]>;
  onPick: (job: BatchJob) => void;
}) {
  const [agents, setAgents] = useState<{ value: string; label: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [model, setModel] = useState<{ model?: string | null; smallModel?: string | null }>({});
  const projectIds = [...new Set(targets.map((t) => t.projectId))].sort((a, b) => a - b);
  useAsyncData(
    () => Promise.all(projectIds.map((id) => api.listProjectActions(id))),
    (perProject) => {
      // Only what every project offers, as each task's own dropdown would.
      const lists = perProject.map(
        (all) =>
          new Map(
            all.filter((l) => l.kind === "agent").map((l) => [normalizeAgentId(l.id), l.title]),
          ),
      );
      const [first = new Map<string, string>(), ...rest] = lists;
      setAgents(
        [...first]
          .filter(([id]) => rest.every((other) => other.has(id)))
          .map(([value, label]) => ({ value, label })),
      );
    },
    (e) => setError(e instanceof Error ? `Could not load agents: ${e.message}` : "No agents"),
    [projectIds.join(",")],
    { enabled: kind === "worker" || kind === "reviewer" },
  );

  if (kind === "model") {
    if (modelAgent === null || targets.length === 0) return null;
    // The draft, shaped as a task: the picker edits it, Apply sends it.
    const draft: Task = {
      ...targets[0],
      body: null,
      modelOverride: model.model ?? null,
      smallModelOverride: model.smallModel ?? null,
    };
    return (
      <div className="task-action-picker">
        <TaskModelControls
          task={draft}
          workerAgent={modelAgent}
          reviewerAgent={null}
          settings={ctx.settings ?? null}
          section="worker"
          onUpdate={async (patch) => setModel((prev) => ({ ...prev, ...patch }))}
        />
        <button
          type="button"
          className="task-pop-btn"
          disabled={Object.keys(model).length === 0}
          onClick={() => onPick({ kind: "model", patch: model })}
        >
          Apply model
        </button>
      </div>
    );
  }

  const [label, options] =
    kind === "worker"
      ? ["Worker agent", [{ value: "", label: "Default" }, ...agents]]
      : kind === "reviewer"
        ? [
            "Review agent",
            [
              { value: "", label: "Default" },
              { value: "none", label: "None (disabled)" },
              ...(hermesReviewerAvailable(ctx.settings?.reviewRelay) ? [HERMES_REVIEW_OPTION] : []),
              ...agents,
            ],
          ]
        : [
            "Host",
            [
              { value: "", label: "Default" },
              ...hosts
                .filter((h) => !h.approvalPending)
                .map((h) => ({ value: h.id, label: hostDisplayName(h.id, hosts) })),
            ],
          ];

  return (
    <div className="task-action-picker">
      <span>{label}</span>
      <Dropdown
        small
        ariaLabel={label}
        value={CHOOSE}
        options={[{ value: CHOOSE, label: "Choose…", disabled: true }, ...options]}
        onChange={(value) => {
          if (value === CHOOSE) return;
          const choice = value === "" ? null : value;
          if (kind === "worker") onPick({ kind, agent: choice });
          else if (kind === "reviewer") onPick({ kind, reviewAgent: choice });
          else onPick({ kind: "host", hostOverride: choice });
        }}
      />
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

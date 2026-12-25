import { useState } from "react";
import { ApiError } from "../api/index.js";
import { useStartSessionFrom } from "../hooks/useStartSessionFrom.js";
import { useDashboardStore } from "../store/index.js";
import { Dropdown, Segmented, TextInput } from "../ui/primitives.js";
import { planSeedPrompt } from "./planWork.js";

// The board's inline "New task" form, split out of the former TasksToolbar (#2840).
// The parent decides whether it is shown; `createTask` is threaded in from the board.
// "Plan" mode (#4510) starts an agent session on a brief instead of creating a task.
export function NewTaskForm({
  projects,
  createTask,
  onCreated,
}: {
  projects: { id: number; name: string }[];
  createTask: (projectId: number, title: string) => Promise<unknown>;
  onCreated: () => void;
}) {
  const [manualProjectId, setManualProjectId] = useState<number | null>(null);
  const projectId =
    manualProjectId !== null && projects.some((p) => p.id === manualProjectId)
      ? manualProjectId
      : (projects[0]?.id ?? null);
  const [mode, setMode] = useState<"task" | "plan">("task");
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const issueLabel = useDashboardStore((s) => s.taskMasterEnv?.issueLabel);
  // Never called without a project: `plan` returns first.
  const startSessionFrom = useStartSessionFrom(projectId ?? 0);

  const submit = () => {
    if (!title.trim() || projectId === null || submitting) return;
    setSubmitting(true);
    setError(null);
    createTask(projectId, title.trim())
      .then(() => {
        setTitle("");
        onCreated();
      })
      .catch((err) => {
        setError(err instanceof ApiError ? err.message : "Failed to create task");
      })
      .finally(() => setSubmitting(false));
  };

  const plan = () => {
    if (!brief.trim() || projectId === null || submitting) return;
    setSubmitting(true);
    setError(null);
    startSessionFrom({
      seedPrompt: planSeedPrompt({ brief, taskLabel: issueLabel ?? "mullion-task" }),
    })
      .then(() => {
        setBrief("");
        onCreated();
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "Failed to start the session");
      })
      .finally(() => setSubmitting(false));
  };

  return (
    <div className={`tasks-panel-new-form${mode === "plan" ? " tasks-panel-new-form--plan" : ""}`}>
      <Segmented
        ariaLabel="New task mode"
        options={[
          { value: "task", label: "Task" },
          { value: "plan", label: "Plan" },
        ]}
        value={mode}
        disabled={submitting}
        onChange={(v) => {
          setMode(v);
          setError(null);
        }}
      />
      <Dropdown
        small
        className="tasks-panel-new-project"
        ariaLabel="Project"
        value={String(projectId ?? "")}
        onChange={(v) => setManualProjectId(Number(v))}
        options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
      />
      {mode === "task" ? (
        <>
          <TextInput
            small
            className="tasks-panel-new-title"
            placeholder="Task title"
            value={title}
            autoFocus
            disabled={submitting}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
            }}
          />
          <button
            className="tasks-panel-new-submit"
            disabled={!title.trim() || projectId === null || submitting}
            onClick={submit}
          >
            {submitting ? "Creating…" : "Create"}
          </button>
        </>
      ) : (
        <>
          <label className="tasks-panel-new-brief">
            What do you want?
            <textarea
              className="ui-input small"
              rows={4}
              value={brief}
              autoFocus
              disabled={submitting}
              onChange={(e) => setBrief(e.target.value)}
            />
          </label>
          <button
            className="tasks-panel-new-submit"
            disabled={!brief.trim() || projectId === null || submitting}
            onClick={plan}
          >
            {submitting ? "Starting…" : "Plan"}
          </button>
        </>
      )}
      {error && <span className="task-detail-error">{error}</span>}
    </div>
  );
}

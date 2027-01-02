import { useState } from "react";
import type { Project } from "../../api/index.js";
import { useDashboardStore } from "../../store/index.js";
import { TextInput, Toggle } from "../../ui/primitives.js";
import { SettingsGroup } from "../../ui/settingsForm.js";
import { ProjectPrioritySelect } from "../../ProjectPrioritySelect.js";
import { parseMaxTaskWorkers } from "./maxTaskWorkers.js";
import type { ProjectSettingsPatch } from "../../../../src/shared/project-settings.js";

// Issue #4215 — auto-claim and the task limit of each project, saved per row.

type ProjectTaskPatch = Pick<ProjectSettingsPatch, "autoClaim" | "maxConcurrentTasks" | "priority">;

function ProjectRow({ project }: { project: Project }) {
  const updateProject = useDashboardStore((s) => s.updateProject);
  const stored = project.maxConcurrentTasks ?? null;
  const [text, setText] = useState(stored === null ? "" : String(stored));
  const [error, setError] = useState<string | null>(null);
  // Only an error of the limit field marks it invalid, not a failed toggle.
  const [limitInvalid, setLimitInvalid] = useState(false);
  // A change from elsewhere (Edit project, another tab) replaces the draft.
  const [seen, setSeen] = useState(stored);
  if (seen !== stored) {
    setSeen(stored);
    setText(stored === null ? "" : String(stored));
    setError(null);
    setLimitInvalid(false);
  }

  const save = (patch: ProjectTaskPatch) => {
    setError(null);
    setLimitInvalid(false);
    updateProject(project.id, patch).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
      setLimitInvalid("maxConcurrentTasks" in patch);
    });
  };

  const commit = () => {
    const parsed = parseMaxTaskWorkers(text);
    if (parsed === undefined) {
      setError("Enter a whole number of 1 or more, or leave it empty for no limit.");
      setLimitInvalid(true);
      return;
    }
    setError(null);
    setLimitInvalid(false);
    if (parsed !== stored) save({ maxConcurrentTasks: parsed });
  };

  const autoClaim = project.autoClaim !== false;

  return (
    <div className="settings-row" data-testid={`task-master-project-${project.id}`}>
      <div className="settings-row-text">
        <div className="settings-row-label">{project.name}</div>
        {error && (
          <div className="settings-row-desc" role="alert" style={{ color: "var(--r)" }}>
            {error}
          </div>
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ color: "var(--dim)" }}>Auto-claim</span>
          <Toggle
            on={autoClaim}
            ariaLabel={`Auto-claim for ${project.name}`}
            onChange={(v) => save({ autoClaim: v })}
          />
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ color: "var(--dim)" }}>Priority</span>
          <ProjectPrioritySelect
            label={`Priority of ${project.name}`}
            value={project.priority ?? "normal"}
            onChange={(priority) => save({ priority })}
          />
        </span>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ color: "var(--dim)" }}>Max tasks at once</span>
          <TextInput
            // Text, not number: a number input reports unparseable text as ""
            // and that would silently clear the limit.
            type="text"
            inputMode="numeric"
            aria-label={`Max tasks at once for ${project.name}`}
            aria-invalid={limitInvalid}
            placeholder="no limit"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
            }}
            style={{ width: 72 }}
          />
        </label>
      </div>
    </div>
  );
}

export function TaskMasterProjects() {
  const projects = useDashboardStore((s) => s.projects);
  return (
    <SettingsGroup
      title="Projects"
      desc="A task needs room under the global, host and project limits. A project limit does not add slots. Pause auto-claim above stops every project."
    >
      {(projects ?? []).map((project) => (
        <ProjectRow key={project.id} project={project} />
      ))}
    </SettingsGroup>
  );
}

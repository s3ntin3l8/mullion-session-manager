import { useState, type ReactNode } from "react";
import type { CreateProjectModalFormState } from "./CreateProjectModal.form.js";
import { parseMaxTaskWorkers } from "./settings/sections/maxTaskWorkers.js";
import { ProjectPrioritySelect } from "./ProjectPrioritySelect.js";
import { TextInput } from "./ui/primitives.js";

function ProjectTaskCheckbox({
  title,
  label,
  checked,
  onChange,
  children,
}: {
  title: string;
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  children: ReactNode;
}) {
  return (
    <div className="create-modal-field">
      <span className="create-modal-field-label">{title}</span>
      <label className="create-modal-dir-confirm-checkbox">
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
        />
        {label}
      </label>
      <span className="create-modal-field-hint">{children}</span>
    </div>
  );
}

export function ProjectTaskSettingsFields({
  settings,
  setSetting,
}: Pick<CreateProjectModalFormState, "settings" | "setSetting">) {
  // The typed text: it can be unreadable, which the setting cannot.
  const [limit, setLimit] = useState(String(settings.maxConcurrentTasks ?? ""));
  return (
    <>
      <ProjectTaskCheckbox
        title="Auto-claim"
        label="Start this project's ready tasks automatically"
        checked={settings.autoClaim ?? true}
        onChange={(value) => setSetting("autoClaim", value)}
      >
        Off: ready tasks wait until you start them. Tasks already queued or running, reviews and fix
        rounds are unchanged.
      </ProjectTaskCheckbox>
      <label className="create-modal-field">
        <span className="create-modal-field-label">Max tasks at once</span>
        <TextInput
          // Text, not number: a number input reports unparseable text as "".
          type="text"
          inputMode="numeric"
          placeholder="no limit"
          aria-label="Max tasks at once"
          value={limit}
          onChange={(event) => {
            setLimit(event.target.value);
            const parsed = parseMaxTaskWorkers(event.target.value);
            // 0 stands in for an unreadable entry, so the save fails loudly.
            setSetting("maxConcurrentTasks", parsed === undefined ? 0 : parsed);
          }}
        />
        <span className="create-modal-field-hint">
          The most tasks of this project that run at the same time. The global and host limits still
          apply.
        </span>
      </label>
      <label className="create-modal-field">
        <span className="create-modal-field-label">Task priority</span>
        <ProjectPrioritySelect
          label="Task priority"
          value={settings.priority ?? "normal"}
          onChange={(value) => setSetting("priority", value)}
        />
        <span className="create-modal-field-hint">
          Whose tasks start first among those with the same Priority: line. It lifts no limit and
          stops no running task.
        </span>
      </label>
      <ProjectTaskCheckbox
        title="Merge on approve"
        label="Merge a task's PR automatically once it's approved"
        checked={settings.mergeOnApprove ?? false}
        onChange={(value) => setSetting("mergeOnApprove", value)}
      >
        Approving a task requests a merge. It lands once GitHub's checks are green and the branch is
        up to date. With this setting off, approving just opens the PR.
      </ProjectTaskCheckbox>
      <ProjectTaskCheckbox
        title="Auto-approve"
        label="Approve a task automatically on a clean review and green CI"
        checked={settings.autoApprove ?? false}
        onChange={(value) => setSetting("autoApprove", value)}
      >
        Needs a review agent configured above — no review agent means no verdict, so a task never
        auto-approves. Combined with merge on approve, a task can go from queued to merged with no
        human click.
      </ProjectTaskCheckbox>
      <ProjectTaskCheckbox
        title="Push task branch on failure"
        label="Save work in progress to origin"
        checked={settings.pushTaskBranchOnFailure ?? false}
        onChange={(value) => setSetting("pushTaskBranchOnFailure", value)}
      >
        When a task runs out of time or pauses for a rate limit, Mullion commits any unfinished work
        and tries to push the task branch so it can resume on another host.
      </ProjectTaskCheckbox>
    </>
  );
}

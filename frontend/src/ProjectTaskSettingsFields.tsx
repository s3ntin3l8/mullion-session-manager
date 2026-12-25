import type { ReactNode } from "react";
import { ProjectPrioritySelect, type ProjectPriority } from "./ProjectPrioritySelect.js";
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
  mergeOnApprove,
  onMergeOnApproveChange,
  autoApprove,
  onAutoApproveChange,
  pushTaskBranchOnFailure,
  onPushTaskBranchOnFailureChange,
  autoClaim,
  onAutoClaimChange,
  maxConcurrentTasks,
  onMaxConcurrentTasksChange,
  priority,
  onPriorityChange,
}: {
  mergeOnApprove: boolean;
  onMergeOnApproveChange: (value: boolean) => void;
  autoApprove: boolean;
  onAutoApproveChange: (value: boolean) => void;
  pushTaskBranchOnFailure: boolean;
  onPushTaskBranchOnFailureChange: (value: boolean) => void;
  autoClaim: boolean;
  onAutoClaimChange: (value: boolean) => void;
  maxConcurrentTasks: string;
  onMaxConcurrentTasksChange: (value: string) => void;
  priority: ProjectPriority;
  onPriorityChange: (value: ProjectPriority) => void;
}) {
  return (
    <>
      <ProjectTaskCheckbox
        title="Auto-claim"
        label="Start this project's ready tasks automatically"
        checked={autoClaim}
        onChange={onAutoClaimChange}
      >
        Off: ready tasks wait until you start them. Tasks already claimed or running, reviews and
        fix rounds are unchanged.
      </ProjectTaskCheckbox>
      <label className="create-modal-field">
        <span className="create-modal-field-label">Max tasks at once</span>
        <TextInput
          // Text, not number: a number input reports unparseable text as "".
          type="text"
          inputMode="numeric"
          placeholder="no limit"
          aria-label="Max tasks at once"
          value={maxConcurrentTasks}
          onChange={(event) => onMaxConcurrentTasksChange(event.target.value)}
        />
        <span className="create-modal-field-hint">
          The most tasks of this project that run at the same time. The global and host limits still
          apply.
        </span>
      </label>
      <label className="create-modal-field">
        <span className="create-modal-field-label">Task priority</span>
        <ProjectPrioritySelect label="Task priority" value={priority} onChange={onPriorityChange} />
        <span className="create-modal-field-hint">
          Whose tasks start first among those with the same Priority: line. It lifts no limit and
          stops no running task.
        </span>
      </label>
      <ProjectTaskCheckbox
        title="Merge on approve"
        label="Merge a task's PR automatically once it's approved"
        checked={mergeOnApprove}
        onChange={onMergeOnApproveChange}
      >
        Approving a task requests a merge. It lands once GitHub's checks are green and the branch is
        up to date. With this setting off, approving just opens the PR.
      </ProjectTaskCheckbox>
      <ProjectTaskCheckbox
        title="Auto-approve"
        label="Approve a task automatically on a clean review and green CI"
        checked={autoApprove}
        onChange={onAutoApproveChange}
      >
        Needs a review agent configured above — no review agent means no verdict, so a task never
        auto-approves. Combined with merge on approve, a task can go from claimed to merged with no
        human click.
      </ProjectTaskCheckbox>
      <ProjectTaskCheckbox
        title="Push task branch on failure"
        label="Save work in progress to origin"
        checked={pushTaskBranchOnFailure}
        onChange={onPushTaskBranchOnFailureChange}
      >
        When a task runs out of time or pauses for a rate limit, Mullion commits any unfinished work
        and tries to push the task branch so it can resume on another host.
      </ProjectTaskCheckbox>
    </>
  );
}

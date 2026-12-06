import type { ReactNode } from "react";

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
}: {
  mergeOnApprove: boolean;
  onMergeOnApproveChange: (value: boolean) => void;
  autoApprove: boolean;
  onAutoApproveChange: (value: boolean) => void;
  pushTaskBranchOnFailure: boolean;
  onPushTaskBranchOnFailureChange: (value: boolean) => void;
}) {
  return (
    <>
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

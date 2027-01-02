import { useDashboardStore } from "../store/index.js";
import { CreateProjectModal } from "../CreateProjectModal.js";
import { NoSetupRecipeHint } from "../NoSetupRecipeHint.js";
import type { Host, Project } from "../api/index.js";

// The Edit-project dialog, opened with the project's current settings: the
// sidebar project header's Edit and the launcher's (#3048).
export function ProjectEditModal({
  project,
  hosts,
  onClose,
  surface,
}: {
  project: Project;
  hosts: Host[];
  onClose: () => void;
  // #3071 — "embedded" in the New session launcher (CreateProjectModal.tsx).
  surface?: "modal" | "embedded";
}) {
  return (
    <CreateProjectModal
      mode="edit"
      surface={surface}
      // #3588 — no setup recipe, and a dock start went without dependencies.
      lead={<NoSetupRecipeHint projectId={project.id} />}
      initialName={project.name}
      initialPath={project.cwd}
      projectId={project.id}
      initialSettings={project}
      // Issue #1951 follow-up — the project's own host and where it
      // lives on the others, so the "Also lives on" rows open filled.
      hosts={hosts}
      projectHostId={project.hostId}
      initialHostCwds={project.hostCwds}
      initialHostCwdsMeta={project.hostCwdsMeta}
      initialPlacementConstraints={project.placementConstraints}
      initialPreProvision={project.preProvision}
      onClose={onClose}
      onCreate={(values) => useDashboardStore.getState().updateProject(project.id, values)}
    />
  );
}

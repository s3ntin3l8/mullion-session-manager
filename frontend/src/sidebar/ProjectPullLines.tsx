import { FinishPull } from "../git/FinishPull.js";
import { INTERRUPTED_PULL_MESSAGE, isDefaultBranchName } from "../git/gitReasons.js";
import type { useProjectPull } from "../git/useProjectPull.js";
import { useDashboardStore } from "../store/index.js";
import { CloseIcon } from "../ui/icons.js";

// One line per host under the project header, after a Git pull of a project
// with several checkouts.
export function ProjectPullLines({
  projectId,
  pull,
}: {
  projectId: number;
  pull: ReturnType<typeof useProjectPull>;
}) {
  const ownHostId = useDashboardStore((s) => s.projects.find((p) => p.id === projectId)?.hostId);
  const defaultBranch = useDashboardStore(
    (s) => s.gitBranchesByProject?.[projectId]?.defaultBranch,
  );
  if (pull.lines.length === 0) return null;
  return (
    <div role="status">
      {pull.lines.map((line) => (
        <div
          key={line.hostId}
          className={`project-pull-line${line.status === "problem" ? " problem" : ""}`}
        >
          <span className="project-pull-text">
            {line.name}
            {line.branch && !isDefaultBranchName(line.branch, defaultBranch)
              ? ` (${line.branch})`
              : ""}
            : {line.message}
          </span>
          {line.status === "problem" && (
            <>
              <button
                type="button"
                className="git-panel-fetch-btn"
                aria-label={`Retry pull on ${line.name}`}
                onClick={() => void pull.retry(line.hostId)}
              >
                Retry
              </button>
              <button
                type="button"
                className="project-pull-dismiss"
                aria-label={`Dismiss ${line.name}`}
                title="Dismiss"
                onClick={() => pull.dismiss(line.hostId)}
              >
                <CloseIcon size={11} />
              </button>
            </>
          )}
          {line.message === INTERRUPTED_PULL_MESSAGE && (
            <FinishPull
              key={`${projectId}:${line.hostId}`}
              projectId={projectId}
              hostId={line.hostId === ownHostId ? undefined : line.hostId}
              label={`Finish pull on ${line.name}`}
              onDone={(message) => pull.settle(line.hostId, message)}
            />
          )}
        </div>
      ))}
    </div>
  );
}

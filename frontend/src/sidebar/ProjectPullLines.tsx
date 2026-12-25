import { isDefaultBranchName } from "../git/gitReasons.js";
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
        </div>
      ))}
    </div>
  );
}

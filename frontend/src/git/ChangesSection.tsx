import { useState } from "react";
import type { GitFileStatus, GitStatus } from "../api/index.js";
import { ProjectFileDiff } from "../SourceControlSection.js";
import { CheckoutCommentsBar } from "../DiffCommentsBar.js";
import { useDashboardStore } from "../store/index.js";
import { FileTextIcon } from "../ui/icons.js";
import { IconButton, SidebarRow, SidebarSection, StatusChip } from "../ui/sidebar/index.js";
import type { Tone } from "../lib/statusTone.js";

const STATUS_TONE: Record<GitFileStatus["status"], Tone> = {
  A: "success",
  D: "danger",
  U: "danger",
  M: "warn",
  "?": "neutral",
};

export interface ChangesSectionProps {
  projectId: number;
  /** The session whose checkout the changes are read from; null = the project's default. */
  sessionId?: number | null;
  /** The project's checkout on a named host, whose status the store does not
   * hold. Its files cannot be opened in the editor from here. */
  host?: { hostId: string; status: GitStatus | null | undefined; error: string | null };
  onEditFile: (path: string) => void;
}

/** The working-tree changes, one SidebarRow per file with the inline diff. */
export function ChangesSection({
  projectId,
  sessionId = null,
  host,
  onEditFile,
}: ChangesSectionProps) {
  const storeStatus = useDashboardStore((s) =>
    sessionId === null ? s.gitStatuses[projectId] : s.sessionGitStatuses[sessionId],
  );
  // Problems are tracked per project; a session's checkout has none of its own.
  const storeProblem = useDashboardStore((s) =>
    sessionId === null ? s.gitProblems[projectId] : null,
  );
  const status = host ? host.status : storeStatus;
  const problem = host ? null : storeProblem;
  // The open diff belongs to the checkout it was opened in.
  const [expanded, setExpanded] = useState<{
    projectId: number;
    sessionId: number | null;
    path: string;
  } | null>(null);
  const openPath =
    expanded?.projectId === projectId && expanded.sessionId === sessionId ? expanded.path : null;

  return (
    <SidebarSection
      title="Changes"
      count={status?.files.length}
      persistKey="git.changes"
      defaultOpen
    >
      {problem && status && (
        <div className="sc-row-error" role="status">
          Showing the last known status. {problem.message}
        </div>
      )}
      {host?.error ? (
        <div className="sc-row-error" role="alert">
          {host.error}
        </div>
      ) : host && status === undefined ? (
        <div className="sc-empty">Loading changes…</div>
      ) : !status ? (
        <div className="sc-empty">
          {problem
            ? problem.message
            : sessionId === null && !host
              ? "Not a git repository."
              : "No git status for this checkout (not a repository, or its host is unreachable)."}
        </div>
      ) : status.isClean ? (
        <div className="sc-empty">Working tree clean</div>
      ) : (
        status.files.map((file) => {
          const isDirectory = file.path.endsWith("/");
          const name = file.path.split("/").filter(Boolean).pop() ?? file.path;
          return (
            <div key={file.path}>
              <SidebarRow
                lead={
                  <span
                    className={`sb-dot sb-dot--${STATUS_TONE[file.status]}`}
                    aria-hidden="true"
                  />
                }
                title={<span title={file.path}>{name}</span>}
                meta={<span className="mono">{file.path}</span>}
                trailing={<StatusChip tone={STATUS_TONE[file.status]}>{file.status}</StatusChip>}
                actions={
                  file.status !== "D" && !isDirectory && !host ? (
                    <IconButton label={`Edit ${file.path}`} onClick={() => onEditFile(file.path)}>
                      <FileTextIcon size={13} />
                    </IconButton>
                  ) : undefined
                }
                selected={openPath === file.path}
                onClick={
                  isDirectory
                    ? undefined
                    : () =>
                        setExpanded(
                          openPath === file.path ? null : { projectId, sessionId, path: file.path },
                        )
                }
              />
              {!isDirectory && openPath === file.path && (
                <ProjectFileDiff
                  projectId={projectId}
                  sessionId={sessionId ?? undefined}
                  hostId={host?.hostId}
                  filePath={file.path}
                />
              )}
            </div>
          );
        })
      )}
      <CheckoutCommentsBar projectId={projectId} sessionId={sessionId} hostId={host?.hostId} />
      {status?.hasConflicts && (
        <div className="sc-row-error" role="alert">
          This checkout has unresolved merge conflicts.
        </div>
      )}
    </SidebarSection>
  );
}

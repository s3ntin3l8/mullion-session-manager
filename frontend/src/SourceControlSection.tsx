import { useCallback, useState } from "react";
import { commitsBehind, pullBlockedReason } from "./git/gitSync.js";
import { api, LOCAL_HOST_ID } from "./api/index.js";
import { sessionTarget } from "./api/target.js";
import type { GitFileStatus, GitStatus } from "./api/index.js";
import { useDashboardStore } from "./store/index.js";
import { INTERRUPTED_PULL_MESSAGE, pullReasonMessage } from "./git/gitReasons.js";
import { FinishPull } from "./git/FinishPull.js";
import { HostPullControls } from "./git/HostPullControls.js";
import { parseUnifiedDiff, type DiffLine } from "./diffUtils.js";
import { DiffView } from "./DiffView.js";
import { CommentableDiff } from "./CommentableDiff.js";
import { CheckoutCommentsBar } from "./DiffCommentsBar.js";
import { useCheckoutKey } from "./hooks/useCheckoutKey.js";
import { useAsyncData } from "./hooks/useAsyncData.js";
import { Dropdown } from "./ui/primitives.js";
import { ErrorText } from "./ui/ErrorText.js";
import { ChevronDownIcon, GitBranchIcon, PullIcon, RefreshIcon } from "./ui/icons.js";
import { SidebarToolbar } from "./right-sidebar/SidebarToolbar.js";
import { useFollowedProject } from "./hooks/useFollowedProject.js";
import type { FollowedProject } from "./hooks/useFollowedProject.js";
import { STORAGE_KEYS, readBool, writeBool } from "./lib/persistedState.js";
import { describeError } from "./lib/describeError.js";

// Same threshold/reasoning as Sidebar.tsx's own BEHIND_STALE_THRESHOLD for
// the project row badge — kept as a separate constant (not exported/shared)
// since this file and Sidebar.tsx duplicate several small conventions
// already (see the file-diff component below), matching the repo's own
// "small guards get duplicated, not shared" precedent.
const BEHIND_STALE_THRESHOLD = 10;

function statusDotClass(status: GitFileStatus["status"]): string {
  switch (status) {
    case "A":
      return "good";
    case "D":
      return "bad";
    case "U":
      return "bad";
    default:
      return "pending";
  }
}

function syncSummary(status: GitStatus): string {
  return [
    status.ahead > 0 ? `↑${status.ahead}` : null,
    commitsBehind(status) > 0 ? `↓${commitsBehind(status)}` : null,
  ]
    .filter(Boolean)
    .join(" ");
}

export interface ProjectFileDiffProps {
  projectId: number;
  filePath: string;
  /** Diff that session's checkout (on its host) instead of the project's default one. */
  sessionId?: number;
  /** Diff the project's checkout on this host instead. */
  hostId?: string;
}

export function ProjectFileDiff({ projectId, filePath, sessionId, hostId }: ProjectFileDiffProps) {
  const [diffLines, setDiffLines] = useState<DiffLine[] | null | undefined>(undefined);
  const gitRefreshTrigger = useDashboardStore((s) => s.gitRefreshTrigger);
  const checkoutKey = useCheckoutKey(projectId, sessionId, hostId);
  // A named host that cannot be asked is not a checkout without changes.
  const [failed, setFailed] = useState(false);

  // No explicit "reset to undefined on filePath change" here — the call
  // site (below) only ever renders one ProjectFileDiff at a time, keyed by
  // its position under the matching file row, so switching which file is
  // expanded unmounts this instance and mounts a fresh one rather than
  // reusing it. Same shape as Sidebar.tsx's own SessionFileDiff.
  useAsyncData(
    () =>
      api.getProjectGitFileDiff(
        projectId,
        filePath,
        hostId === undefined ? sessionTarget(sessionId) : { hostId },
      ),
    (r) => {
      setFailed(false);
      setDiffLines(r.patch ? parseUnifiedDiff(r.patch) : null);
    },
    () => {
      setFailed(hostId !== undefined);
      setDiffLines(null);
    },
    [projectId, filePath, sessionId, hostId, gitRefreshTrigger],
  );

  if (diffLines === undefined) {
    return (
      <div className="session-file-change-diff">
        <span className="session-diff-spinner">…</span>
      </div>
    );
  }

  if (failed) {
    return (
      <div className="session-file-change-diff">
        <ErrorText>Could not load the diff from this host.</ErrorText>
      </div>
    );
  }

  if (diffLines === null || diffLines.length === 0) {
    return (
      <div className="session-file-change-diff">
        <span className="session-diff-empty">No changes</span>
      </div>
    );
  }

  return (
    <div className="session-file-change-diff">
      {checkoutKey === null ? (
        <DiffView lines={diffLines} />
      ) : (
        <CommentableDiff lines={diffLines} path={filePath} checkoutKey={checkoutKey} />
      )}
    </div>
  );
}

export interface SourceControlSectionProps {
  onOpenGit: (projectId: number) => void;
  // Controlled project (the right sidebar resolves it once for every view);
  // hides the section's own follow/pin dropdown.
  projectId?: number | null;
  // Rendered inside the right sidebar: no collapsible "Source Control"
  // header, always expanded, ignores the persisted sidebar collapse flag.
  embedded?: boolean;
}

// Always-visible Source Control summary (issue #433 scope B) — branch,
// ahead/behind, per-file change list with inline diff, Fetch, and (in the
// left sidebar) "Open Source Control", for whichever project the sidebar currently considers
// "active". Collapsed by default; persists that across reloads the same way
// Sidebar.tsx's own row-expand state does (single boolean here, since this
// is one section rather than one entry per id).
export function SourceControlSection(props: SourceControlSectionProps) {
  // A controlled project (right sidebar) never needs the follow/pin machinery
  // — and its projects/sessions/activePanelId subscriptions — so the hook
  // only runs in the uncontrolled wrapper.
  return props.projectId !== undefined ? (
    <SourceControlView {...props} effectiveProjectId={props.projectId} followed={null} />
  ) : (
    <FollowingSourceControl {...props} />
  );
}

function FollowingSourceControl(props: SourceControlSectionProps) {
  const followed = useFollowedProject();
  return (
    <SourceControlView
      {...props}
      effectiveProjectId={followed.effectiveProjectId}
      followed={followed}
    />
  );
}

interface SourceControlViewProps extends SourceControlSectionProps {
  effectiveProjectId: number | null;
  // Present only when the section follows/pins its own project (it owns the
  // picker); null when a parent controls the project.
  followed: FollowedProject | null;
}

function SourceControlView({
  onOpenGit,
  embedded = false,
  effectiveProjectId,
  followed,
}: SourceControlViewProps) {
  const projects = useDashboardStore((s) => s.projects);
  const gitStatuses = useDashboardStore((s) => s.gitStatuses);
  const gitProblems = useDashboardStore((s) => s.gitProblems);
  const fetchProjectGit = useDashboardStore((s) => s.fetchProjectGit);
  const pullProjectGit = useDashboardStore((s) => s.pullProjectGit);

  const [collapsed, setCollapsed] = useState(() =>
    readBool(STORAGE_KEYS.sourceControlCollapsed, true),
  );
  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      writeBool(STORAGE_KEYS.sourceControlCollapsed, next);
      return next;
    });
  }, []);

  const effectiveProject = projects.find((p) => p.id === effectiveProjectId);

  const gitStatus = effectiveProjectId != null ? (gitStatuses[effectiveProjectId] ?? null) : null;
  // gitStatuses[id] === null collapses three distinct states the store
  // itself can't tell apart (Hermes review, PR #506): durably not a repo,
  // never fetched yet, and — for a remote-hosted project only — the agent
  // host being unreachable (store.ts's refreshGitStatuses keeps the last-
  // known-good value for a *transient* failure, but a project that's never
  // had a successful fetch still lands on this same `null`). A local
  // project's host is this process itself, so "not a repo" is always the
  // honest read there; a remote-hosted project's null is genuinely
  // ambiguous, so its label says so rather than asserting a specific cause
  // that might be wrong.
  const isRemoteProject = effectiveProject != null && effectiveProject.hostId !== LOCAL_HOST_ID;

  // Same render-time-adjustment shape as lastDerivedId above — collapses
  // any expanded diff when the section switches to a different project.
  const [expandedFilePath, setExpandedFilePath] = useState<string | null>(null);
  const [expandedFileProjectId, setExpandedFileProjectId] = useState(effectiveProjectId);
  if (effectiveProjectId !== expandedFileProjectId) {
    setExpandedFileProjectId(effectiveProjectId);
    setExpandedFilePath(null);
  }

  const [isFetching, setIsFetching] = useState(false);
  const [isPulling, setIsPulling] = useState(false);
  const [pullError, setPullError] = useState<string | null>(null);
  // A pull's answer belongs to the project it was asked for.
  const [pullErrorProjectId, setPullErrorProjectId] = useState(effectiveProjectId);
  if (effectiveProjectId !== pullErrorProjectId) {
    setPullErrorProjectId(effectiveProjectId);
    setPullError(null);
  }
  // The fetch's own failure — the pull's sibling error above already has
  // one, and the fetch used to have none (audit finding 29).
  const [fetchError, setFetchError] = useState<string | null>(null);

  const handleFetch = useCallback(async () => {
    if (effectiveProjectId == null) return;
    setIsFetching(true);
    setPullError(null);
    setFetchError(null);
    try {
      await fetchProjectGit(effectiveProjectId);
      // Two separate staleness traps, both avoided here:
      //  1. Deliberately NOT store.refreshGitStatuses() — that batch call
      //     dedupes against the 4s live-refresh's own in-flight request
      //     (gitStatusesRefreshInFlight in store.ts), so a click mid-tick
      //     would await a request issued *before* this fetch landed.
      //  2. `fresh: true` bypasses the backend's own ~5s git-status cache
      //     (git-status.ts's CACHE_TTL_MS) — without it, the direct call
      //     below would typically just hand back that same pre-fetch cached
      //     read anyway, and `behind` still wouldn't visibly move (Hermes
      //     review, PR #506).
      // Writing the result straight into the shared store (rather than
      // separate local state) keeps this section and the sidebar's own
      // ahead/behind badge in sync without either going stale.
      const status = await api.getProjectGitStatus(effectiveProjectId, { fresh: true });
      useDashboardStore.setState((s) => ({
        gitStatuses: { ...s.gitStatuses, [effectiveProjectId]: status ?? null },
      }));
    } catch (err) {
      // This used to be console-only, while its SIBLING right below — the
      // pull — sets a visible `pullError`. So a failed fetch was
      // invisible and a failed pull was not (audit finding 29). The
      // section's own error line is the right home for it.
      console.debug("[SourceControlSection] fetch failed", err);
      setFetchError(describeError(err, "Could not fetch the git status — try again."));
    } finally {
      setIsFetching(false);
    }
  }, [effectiveProjectId, fetchProjectGit]);

  const handlePull = useCallback(async () => {
    if (effectiveProjectId == null) return;
    setIsPulling(true);
    setPullError(null);
    try {
      const result = await pullProjectGit(effectiveProjectId);
      if (result.pulled) {
        const status = await api.getProjectGitStatus(effectiveProjectId, { fresh: true });
        useDashboardStore.setState((s) => ({
          gitStatuses: { ...s.gitStatuses, [effectiveProjectId]: status ?? null },
        }));
        void useDashboardStore.getState().refreshGitRefs([effectiveProjectId]);
      } else {
        // The same words the Git panel and the sidebar use — from ONE place.
        // This chain was the third copy of the pull refusals, and it knew
        // neither "not-a-repo" nor "busy" (issue #1896), so a clone the
        // repair was holding read as "Pull failed: a git operation is
        // already running".
        setPullError(pullReasonMessage(result.reason, result.detail));
      }
    } catch (err) {
      console.debug("[SourceControlSection] pull failed", err);
      setPullError(err instanceof Error ? err.message : "Pull request failed — try again.");
    } finally {
      setIsPulling(false);
    }
  }, [effectiveProjectId, pullProjectGit]);

  // Sticky combined sync summary — visible even while collapsed, since it's
  // the one number worth surfacing without expanding the section. `null`
  // entries in gitStatuses (not a repo, or never fetched) are routine, not
  // an error state, so they're silently skipped rather than treated as 0.
  const totals = Object.values(gitStatuses).reduce(
    (acc, s) => (s ? { ahead: acc.ahead + s.ahead, behind: acc.behind + commitsBehind(s) } : acc),
    { ahead: 0, behind: 0 },
  );
  const hasTotals = totals.ahead > 0 || totals.behind > 0;

  if (projects.length === 0) return null;
  const pullBlocked = gitStatus ? pullBlockedReason(gitStatus) : null;

  return (
    <div className="source-control-section">
      {!embedded && (
        <div
          className="sidebar-section-header source-control-header"
          onClick={toggleCollapsed}
          // Issue #1893 — this header was a plain <div onClick>: a keyboard
          // user could not reach it at all, and a screen reader announced it
          // as unlabelled text. The disclosure pattern the codebase had
          // already established: role="button", tabIndex, aria-expanded,
          // aria-controls, and Enter/Space to toggle. Two sibling sites
          // use exactly this shape — the project header and the workspace
          // group's header, both in Sidebar.tsx/WorkspaceSwitcher.tsx — and
          // the task board's lane header is the same disclosure expressed
          // with a native <button> instead.
          role="button"
          tabIndex={0}
          aria-expanded={!collapsed}
          aria-controls="source-control-body"
          onKeyDown={(e) => {
            // The `e.target !== e.currentTarget` guard the siblings use:
            // only treat Enter/Space as "toggle" when the KEYDOWN's own
            // target is the header itself, so a focused descendant cannot
            // toggle it a second time through the key event.
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleCollapsed();
            }
          }}
        >
          <ChevronDownIcon
            size={12}
            className={collapsed ? "ws-group-chevron collapsed" : "ws-group-chevron"}
          />
          <span className="sidebar-section-title">Source Control</span>
          {hasTotals && (
            <span
              className={`source-control-totals${totals.behind > BEHIND_STALE_THRESHOLD ? " stale" : ""}`}
              title={`${totals.ahead} ahead, ${totals.behind} behind origin across all projects (as of last fetch)`}
            >
              {totals.ahead > 0 && <span className="project-git-ahead">↑{totals.ahead}</span>}
              {totals.behind > 0 && <span className="project-git-behind">↓{totals.behind}</span>}
            </span>
          )}
        </div>
      )}
      {(embedded || !collapsed) && effectiveProjectId != null && (
        <div
          // The id is the header's `aria-controls` target — and the header
          // only exists in the non-embedded form, so the embedded one leaves
          // the id off rather than claim a target nothing points at.
          id={embedded ? undefined : "source-control-body"}
          className={`source-control-body${embedded ? " embedded" : ""}`}
        >
          {followed && (
            <div onClick={(e) => e.stopPropagation()}>
              <Dropdown
                small
                options={followed.dropdownOptions}
                value={followed.dropdownValue}
                onChange={followed.onDropdownChange}
              />
            </div>
          )}

          <HostPullControls project={effectiveProject} />
          {/* Same last-known-good convention as the store's batched
              gitStatuses map elsewhere (ProjectSection's own gitDotClass,
              Source Control's pre-first-poll state): "not fetched yet" and
              "durably not a repo" both render as this one empty state
              rather than a distinct loading spinner, since a project that's
              never been a repo would otherwise flash "Loading…" forever. A
              remote-hosted project additionally can't rule out "host
              unreachable" here (see isRemoteProject's own comment above),
              so its label doesn't claim more than the data actually
              supports. */}
          {gitStatus === null ? (
            <div className="github-panel-empty-row" title={effectiveProject?.cwd}>
              {gitProblems[effectiveProjectId]
                ? gitProblems[effectiveProjectId].message
                : isRemoteProject
                  ? "Not a git repository, or the host is unreachable."
                  : "Not a git repository."}
            </div>
          ) : (
            <>
              {gitProblems[effectiveProjectId] && (
                <div className="github-panel-empty-row github-panel-conflicts">
                  Showing the last known status. {gitProblems[effectiveProjectId].message}
                </div>
              )}
              <div className="source-control-branch-row">
                <GitBranchIcon size={13} />
                <span className="source-control-branch-name">{gitStatus.branch}</span>
                {syncSummary(gitStatus) && (
                  <span
                    className="git-panel-ahead-behind"
                    title={`${syncSummary(gitStatus)} (as of last fetch)`}
                  >
                    {syncSummary(gitStatus)}
                  </span>
                )}
              </div>

              {embedded ? (
                <SidebarToolbar
                  actions={[
                    {
                      key: "fetch",
                      label: isFetching ? "Fetching…" : "Fetch",
                      icon: RefreshIcon,
                      onClick: handleFetch,
                      disabled: isFetching || isPulling,
                    },
                    {
                      key: "pull",
                      label: isPulling
                        ? "Pulling…"
                        : pullBlocked
                          ? `Pull (${pullBlocked})`
                          : "Pull (fast-forward from tracking branch)",
                      icon: PullIcon,
                      onClick: handlePull,
                      disabled: isPulling || isFetching || pullBlocked !== null,
                    },
                  ]}
                />
              ) : (
                <div className="source-control-actions">
                  <button
                    className="git-panel-fetch-btn"
                    onClick={handleFetch}
                    disabled={isFetching || isPulling}
                  >
                    {isFetching ? "⟳" : "↻"} Fetch
                  </button>
                  <button
                    className="git-panel-fetch-btn"
                    onClick={handlePull}
                    disabled={isPulling || isFetching || pullBlocked !== null}
                    title={pullBlocked ?? "Fast-forward pull from tracking branch"}
                  >
                    {isPulling ? "⟳" : "↓"} Pull
                  </button>
                  <button
                    className="git-panel-fetch-btn"
                    onClick={() => onOpenGit(effectiveProjectId)}
                  >
                    Open Source Control
                  </button>
                </div>
              )}

              {pullError && (
                <ErrorText className="github-panel-empty-row github-panel-conflicts">
                  {pullError}
                </ErrorText>
              )}
              {pullError === INTERRUPTED_PULL_MESSAGE && (
                <FinishPull
                  key={effectiveProjectId}
                  projectId={effectiveProjectId}
                  onDone={setPullError}
                />
              )}

              {fetchError && (
                <ErrorText className="github-panel-empty-row github-panel-conflicts">
                  {fetchError}
                </ErrorText>
              )}

              {gitStatus.isClean ? (
                <div className="github-panel-empty-row">Working tree clean</div>
              ) : (
                <div className="github-panel-section">
                  {gitStatus.files.map((file) => {
                    const isDirectory = file.path.endsWith("/");
                    return (
                      <div key={file.path}>
                        <button
                          type="button"
                          className="github-panel-row source-control-file-row"
                          disabled={isDirectory}
                          aria-expanded={isDirectory ? undefined : expandedFilePath === file.path}
                          onClick={() =>
                            !isDirectory &&
                            setExpandedFilePath((prev) => (prev === file.path ? null : file.path))
                          }
                        >
                          <span className={`github-panel-ci-dot ${statusDotClass(file.status)}`} />
                          <span className="github-panel-row-number">{file.status}</span>
                          <span className="github-panel-row-title">{file.path}</span>
                        </button>
                        {!isDirectory && expandedFilePath === file.path && (
                          <ProjectFileDiff projectId={effectiveProjectId} filePath={file.path} />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <CheckoutCommentsBar projectId={effectiveProjectId} />

              {gitStatus.hasConflicts && (
                <div className="github-panel-empty-row github-panel-conflicts">
                  This checkout has unresolved merge conflicts.
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

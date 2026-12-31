// #4623 — the task detail of a feature build: the stop it waits at, with a reply
// to it, and the parts of its plan. On a phone this is all a person needs; the
// orchestrator's terminal stays closed.
import { useState } from "react";
import type { ReactNode } from "react";
import { api } from "../api/index.js";
import type { Session, Task } from "../api/index.js";
import {
  featureProgress,
  featureStopText,
  PART_GROUPS,
  PART_STATE_TEXT,
  partTierText,
  plannedBuildText,
  type FeaturePart,
  taskStepOf,
} from "../featureBuild.js";
import { INSTALLING_LABEL, targetKey, useBranchPreview } from "../hooks/useBranchPreview.js";
import type { BranchPreviewTarget } from "../hooks/useBranchPreview.js";
import { useIssue } from "../hooks/useGitHubData.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import { ErrorText } from "../ui/ErrorText.js";
import { ExternalLinkIcon } from "../ui/icons.js";
import { Markdown } from "../ui/Markdown.js";
import { SidebarSection, StatusChip } from "../ui/sidebar/index.js";
import { safeGithubUrl } from "../needsHuman.js";
import { STATUS_PRESENTATION } from "../sessionStatus.js";

const MAX_REPLY = 4_000;

/** "Open preview" at a preview stop: the feature pull request, or its branch before there is one. */
function FeaturePreview({ task }: { task: Task }) {
  const { open, starting, installing } = useBranchPreview(task.projectId);
  const [noControl, setNoControl] = useState(false);
  const branch = task.branchName;
  if (!branch) return null;
  const target: BranchPreviewTarget =
    task.prNumber === null
      ? { kind: "branch", branch }
      : { kind: "pr", number: task.prNumber, branch };
  const busy = starting.has(targetKey(target));

  const start = async () => {
    if (busy) return;
    setNoControl(false);
    // No existing preview is passed, so the server brings the branch up to date.
    setNoControl((await open(target, null)) === "no_preview_control");
  };

  return (
    <>
      <button
        type="button"
        className="notif-gate-btn"
        aria-disabled={busy}
        onClick={() => void start()}
      >
        {installing.has(targetKey(target))
          ? INSTALLING_LABEL
          : busy
            ? "Starting preview…"
            : "Open preview"}
      </button>
      {noControl && (
        <div role="alert">
          This project has no dock control that serves previews. Set one up in its{" "}
          <button
            type="button"
            className="sb-link"
            onClick={() => useDashboardStore.getState().openProjectSettings(task.projectId, "dock")}
          >
            Dock settings
          </button>
          .
        </div>
      )}
    </>
  );
}

/** The orchestrator's note at a stop, a field for feedback, and "Continue". */
export function FeatureStopReply({ task }: { task: Task }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stop = featureStopText(task);
  if (!stop) return null;

  const send = async () => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      await api.replyToFeatureStop(task.id, text);
      setText("");
      await useDashboardStore.getState().refreshTasks();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="sc-callout sc-callout--warn feature-stop" data-testid="feature-stop">
      <strong role="status">{stop}</strong>
      {task.featureStopNote && (
        <Markdown text={task.featureStopNote} className="feature-stop-note" />
      )}
      {task.featureStopKind === "preview" && <FeaturePreview task={task} />}
      <label className="feature-stop-label" htmlFor={`feature-reply-${task.id}`}>
        Feedback (optional)
      </label>
      <textarea
        id={`feature-reply-${task.id}`}
        className="feature-stop-input"
        rows={3}
        maxLength={MAX_REPLY}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button
        type="button"
        className="notif-gate-btn notif-gate-approve"
        aria-disabled={sending}
        onClick={() => void send()}
      >
        {sending ? "Sending…" : "Continue"}
      </button>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

function PartSession({
  sessionId,
  session,
}: {
  sessionId: number | null;
  session: Session | undefined;
}) {
  const openSession = useDashboardStore((s) => s.openSessionInWorkspace);
  if (sessionId === null) return null;
  if (!session) return <span className="sb-dim">session ended</span>;
  return (
    <button type="button" className="sb-link" onClick={() => openSession(session.id)}>
      child session
    </button>
  );
}

function ExternalLink({ href, label }: { href: string; label: string }) {
  return (
    <a className="sb-link" href={href} target="_blank" rel="noreferrer">
      {label}
      <ExternalLinkIcon size={10} aria-hidden="true" />
    </a>
  );
}

function PartRow(props: {
  title: string;
  state: string;
  done: boolean;
  /** The part's own tier, when it differs from the Tasks step's. */
  tier?: string | null;
  /** The dot of the part's running session. */
  dot?: string;
  children: ReactNode;
}) {
  return (
    <li className="feature-part">
      <div className="feature-part-head">
        {props.dot && (
          <span className="session-dot-wrap">
            <span className={`session-dot-${props.dot}`} />
            <span className="visually-hidden">running</span>
          </span>
        )}
        <span className="feature-part-title" title={props.title}>
          {props.title}
        </span>
        {props.tier && <StatusChip tone="info">{props.tier}</StatusChip>}
        <StatusChip tone={props.done ? "success" : "neutral"}>{props.state}</StatusChip>
      </div>
      <div className="feature-part-links">{props.children}</div>
    </li>
  );
}

function PartsCard({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <SidebarSection title="Parts" persistKey="task-detail-parts" variant="card">
      <div className="sb-dim">{heading}</div>
      {children}
    </SidebarSection>
  );
}

const issueBaseOf = (task: Task) => task.htmlUrl?.replace(/\/\d+$/, "") ?? null;

/** Before the start, the epic's sub-issues stand in for the parts. */
function PlannedParts({ task, heading }: { task: Task; heading: string }) {
  // A planned epic is a GitHub issue: its sub-issue counts come from there.
  const { data } = useIssue(task.projectId, task.issueNumber!);
  const issueBase = issueBaseOf(task);
  return (
    <PartsCard heading={heading}>
      <ul className="feature-parts">
        {data?.subIssues.map((sub) => (
          <PartRow
            key={`${sub.repo ?? ""}#${sub.number}`}
            title={sub.title}
            state={sub.state === "closed" ? "done" : "not started"}
            done={sub.state === "closed"}
          >
            <ExternalLink
              href={
                sub.repo
                  ? `https://github.com/${sub.repo}/issues/${sub.number}`
                  : `${issueBase}/${sub.number}`
              }
              label={`${sub.repo ?? ""}#${sub.number}`}
            />
          </PartRow>
        ))}
      </ul>
    </PartsCard>
  );
}

/** The parts of the plan; before there is a build, the sub-issues it would take in. */
export function FeatureParts({ task }: { task: Task }) {
  const sessions = useDashboardStore((s) => s.sessions);
  const taskStep = useDashboardStore(taskStepOf);
  if (!task.featureMode) {
    const heading = plannedBuildText(task);
    return heading && <PlannedParts task={task} heading={heading} />;
  }
  const parts = task.featureParts ?? [];
  const progress = featureProgress(parts);
  const issueBase = issueBaseOf(task);
  const row = (part: FeaturePart) => {
    const prUrl = safeGithubUrl(part.prUrl);
    const session = sessions.find((s) => s.id === part.sessionId);
    const running = task.workingParts?.some((p) => p.key === part.key);
    return (
      <PartRow
        key={part.key}
        title={part.title}
        state={PART_STATE_TEXT[part.state]}
        tier={partTierText(part.model, taskStep)}
        done={part.state === "merged"}
        dot={running ? STATUS_PRESENTATION[session?.sessionStatus ?? "working"].tone : undefined}
      >
        {part.issueNumber !== null && issueBase && (
          <ExternalLink href={`${issueBase}/${part.issueNumber}`} label={`#${part.issueNumber}`} />
        )}
        {part.prNumber !== null && prUrl && (
          <ExternalLink href={prUrl} label={`PR #${part.prNumber}`} />
        )}
        <PartSession sessionId={part.sessionId} session={session} />
      </PartRow>
    );
  };
  return (
    <PartsCard heading={`Feature build${progress ? ` · ${progress}` : " · no plan yet"}`}>
      {PART_GROUPS.map(([state, label]) => {
        const group = parts.filter((p) => p.state === state);
        if (group.length === 0) return null;
        const list = <ul className="feature-parts">{group.map(row)}</ul>;
        return state === "merged" ? (
          <details key={state} className="feature-part-group">
            <summary>
              {label} ({group.length})
            </summary>
            {list}
          </details>
        ) : (
          <div key={state} className="feature-part-group">
            <div className="sb-hier-label">{label}</div>
            {list}
          </div>
        );
      })}
    </PartsCard>
  );
}

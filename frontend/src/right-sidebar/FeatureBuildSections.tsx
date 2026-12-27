// #4623 — the task detail of a feature build: the stop it waits at, with a reply
// to it, and the parts of its plan. On a phone this is all a person needs; the
// orchestrator's terminal stays closed.
import { useState } from "react";
import { api } from "../api/index.js";
import type { Session, Task } from "../api/index.js";
import { featureProgress, featureStopText, PART_STATE_TEXT } from "../featureBuild.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import { ErrorText } from "../ui/ErrorText.js";
import { ExternalLinkIcon } from "../ui/icons.js";
import { SidebarSection, StatusChip } from "../ui/sidebar/index.js";
import { FeatureBuildControl } from "../unified-board/FeatureBuildControl.js";
import { safeGithubUrl } from "../needsHuman.js";

const MAX_REPLY = 4_000;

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
      {task.featureStopNote && <div className="feature-stop-note">{task.featureStopNote}</div>}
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

/** The parts of the plan, and "Stop feature build" while the task is not running. */
export function FeatureParts({ task }: { task: Task }) {
  const sessions = useDashboardStore((s) => s.sessions);
  if (!task.featureMode) return null;
  const parts = task.featureParts ?? [];
  const progress = featureProgress(parts);
  const repo = task.htmlUrl?.match(/^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/issues\/\d+$/)?.[1] ?? null;
  const issueBase = task.htmlUrl?.replace(/\/\d+$/, "") ?? null;
  return (
    <SidebarSection title="Parts" persistKey="task-detail-parts" variant="card">
      <div className="sb-dim">Feature build{progress ? ` · ${progress}` : " · no plan yet"}</div>
      <ul className="feature-parts">
        {parts.map((part) => {
          const prUrl = safeGithubUrl(part.prUrl);
          return (
            <li key={part.key} className="feature-part">
              <div className="feature-part-head">
                <span className="feature-part-title">{part.title}</span>
                <StatusChip tone={part.state === "merged" ? "success" : "neutral"}>
                  {PART_STATE_TEXT[part.state]}
                </StatusChip>
              </div>
              <div className="feature-part-links">
                {part.issueNumber !== null && issueBase && (
                  <a
                    className="sb-link"
                    href={`${issueBase}/${part.issueNumber}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    #{part.issueNumber}
                    <ExternalLinkIcon size={10} aria-hidden="true" />
                  </a>
                )}
                {part.prNumber !== null && prUrl && (
                  <a className="sb-link" href={prUrl} target="_blank" rel="noreferrer">
                    PR #{part.prNumber}
                    <ExternalLinkIcon size={10} aria-hidden="true" />
                  </a>
                )}
                <PartSession
                  sessionId={part.sessionId}
                  session={sessions.find((s) => s.id === part.sessionId)}
                />
              </div>
            </li>
          );
        })}
      </ul>
      {repo && task.issueNumber !== null && (
        <span className="epic-donext">
          <FeatureBuildControl repo={repo} number={task.issueNumber} />
        </span>
      )}
    </SidebarSection>
  );
}

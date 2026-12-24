import { useState } from "react";
import type { TaskPrerequisite } from "./api/index.js";
import { initialTicks, isTickable, toggleTick, type ClaimPrompt } from "./claimPrerequisites.js";
import { useDashboardStore } from "./store/index.js";
import { Modal } from "./ui/Modal.js";

const STATE_LABEL: Record<TaskPrerequisite["state"], string> = {
  underway: "Under way",
  automatic: "Auto-claim will start it",
  queueable: "Ready",
  backlog: "In Backlog",
  unavailable: "Unavailable",
};

/** #4218 — mounted once; shows the store's pending claim question, if any. */
export function ClaimPrerequisitesDialog() {
  const prompt = useDashboardStore((s) => s.claimPrompt);
  return prompt ? <PromptDialog key={prompt.seq} prompt={prompt} /> : null;
}

function PromptDialog({ prompt }: { prompt: ClaimPrompt }) {
  const { task, batch, list, loadError, decide } = prompt;
  const entries = list?.prerequisites ?? [];
  const [ticked, setTicked] = useState(() => initialTicks(entries));
  const name =
    task === null
      ? "the selected tasks"
      : task.issueNumber !== null
        ? `#${task.issueNumber}`
        : `task ${task.id}`;
  const subject = task === null ? "The selected tasks are" : `${name} is`;
  const waits = task === null ? "The tasks that need them will" : `${name} will`;
  const chosen = entries.filter((p) => ticked.has(p.key)).map((p) => p.taskId as number);
  const willWait = entries.some(
    (p) => p.state === "unavailable" || (isTickable(p) && !ticked.has(p.key)),
  );
  const title = !list
    ? `${subject} waiting for other tasks`
    : `${subject} waiting for ${entries.length} other ${entries.length === 1 ? "task" : "tasks"}`;

  return (
    <Modal
      onClose={() => decide(null)}
      title={title}
      footer={
        <>
          <button className="create-modal-cancel" onClick={() => decide(null)}>
            Cancel
          </button>
          <button
            className={chosen.length > 0 ? "create-modal-cancel" : "create-modal-submit"}
            onClick={() => decide([])}
          >
            {task === null ? `Only the ${batch} selected` : `Only ${name}`}
          </button>
          {chosen.length > 0 && (
            <button className="create-modal-submit" onClick={() => decide(chosen)}>
              Queue all {chosen.length + Math.max(batch, 1)}
            </button>
          )}
        </>
      }
    >
      {loadError && (
        <p className="claim-prereq-error" role="alert">
          Could not load the prerequisites: {loadError}
        </p>
      )}
      {entries.length > 0 && (
        <ol className="claim-prereq-list">
          {entries.map((p) => (
            <PrerequisiteRow
              key={p.key}
              entry={p}
              ticked={ticked.has(p.key)}
              onToggle={() => setTicked((current) => toggleTick(entries, current, p.key))}
            />
          ))}
        </ol>
      )}
      {list?.truncated && (
        <p className="create-modal-field-hint">The list was cut: there are more prerequisites.</p>
      )}
      {list?.blockersUnknown && (
        <p className="create-modal-field-hint">
          The blockers of {name} could not all be checked on GitHub.
        </p>
      )}
      {willWait && (
        <p className="create-modal-field-hint">
          {waits} wait until {task === null ? "they are" : "it is"} closed.
        </p>
      )}
    </Modal>
  );
}

function PrerequisiteRow({
  entry,
  ticked,
  onToggle,
}: {
  entry: TaskPrerequisite;
  ticked: boolean;
  onToggle: () => void;
}) {
  const label = entry.issueNumber > 0 ? `#${entry.issueNumber} ${entry.title}` : entry.title;
  const details = [
    entry.state === "unavailable" ? entry.reason : STATE_LABEL[entry.state],
    entry.projectName,
    entry.waitsFor.length > 0
      ? `waits for ${entry.waitsFor.map((w) => `#${w.issueNumber}`).join(", ")}`
      : null,
    entry.blockersUnknown ? "its blockers could not be checked" : null,
  ].filter(Boolean);
  const text = (
    <span className="claim-prereq-text">
      <span className="claim-prereq-title">{label}</span>
      <span className="claim-prereq-meta">{details.join(" · ")}</span>
    </span>
  );
  return (
    <li className="claim-prereq-row">
      {isTickable(entry) ? (
        <label className="claim-prereq-pick">
          <input type="checkbox" checked={ticked} onChange={onToggle} />
          {text}
        </label>
      ) : (
        <span className="claim-prereq-pick">
          <span className="claim-prereq-nobox" aria-hidden="true" />
          {text}
        </span>
      )}
    </li>
  );
}

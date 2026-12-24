import { useState } from "react";
import type { FormEvent } from "react";
import { MAX_SAVED_VIEWS, MAX_VIEW_NAME_LENGTH } from "../../../src/shared/saved-task-views.js";
import { ConfirmButton } from "../ui/ConfirmButton.js";
import { CheckIcon, CloseIcon } from "../ui/icons.js";
import type { TaskViewsApi } from "./useTaskViews.js";

function NameForm({
  label,
  busy,
  initial = "",
  onSubmit,
  onCancel,
}: {
  label: string;
  /** A write is in flight, so another would be ignored. */
  busy: boolean;
  initial?: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() !== "") onSubmit(name);
  };
  return (
    <form className="task-view-form" onSubmit={submit}>
      <input
        className="ui-input ui-input--sm"
        aria-label={label}
        placeholder="View name"
        maxLength={MAX_VIEW_NAME_LENGTH}
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          // Ends the edit only, not the menu or sheet around it.
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }}
      />
      <button type="submit" className="task-pop-btn" disabled={busy || name.trim() === ""}>
        Save
      </button>
      <button type="button" className="task-pop-btn" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

/** The saved views: the toolbar's "Views" menu, and the top of the phone's filter sheet. */
export function TaskViewsPanel({
  api,
  onChosen,
}: {
  api: TaskViewsApi;
  /** A view was applied: the menu closes, the phone sheet stays. */
  onChosen?: () => void;
}) {
  const { views, current, changed } = api;
  // What is being typed: a new view's name, or the id of the view being renamed.
  const [naming, setNaming] = useState<"new" | string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (write: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await write();
      setNaming(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="task-views-panel" aria-busy={busy || undefined}>
      <div className="task-pop-h">Saved views</div>
      {views.length === 0 && <div className="task-pop-empty">No saved views yet.</div>}
      <ul className="task-view-list">
        {views.map((v, i) =>
          naming === v.id ? (
            <li key={v.id}>
              <NameForm
                label={`New name for ${v.name}`}
                busy={busy}
                initial={v.name}
                onSubmit={(name) => void run(() => api.rename(v.id, name))}
                onCancel={() => setNaming(null)}
              />
            </li>
          ) : (
            <li key={v.id} className="task-view-row">
              <button
                type="button"
                className="task-view-pick"
                aria-current={current?.id === v.id || undefined}
                disabled={busy}
                onClick={() => {
                  api.apply(v);
                  onChosen?.();
                }}
              >
                <span className="task-view-check">
                  {current?.id === v.id && <CheckIcon size={12} aria-hidden="true" />}
                </span>
                <span className="task-pop-item-label">{v.name}</span>
              </button>
              <button
                type="button"
                className="task-view-act"
                aria-label={`Move ${v.name} up`}
                title="Move up"
                disabled={i === 0 || busy}
                onClick={() => void run(() => api.move(v.id, -1))}
              >
                ↑
              </button>
              <button
                type="button"
                className="task-view-act"
                aria-label={`Move ${v.name} down`}
                title="Move down"
                disabled={i === views.length - 1 || busy}
                onClick={() => void run(() => api.move(v.id, 1))}
              >
                ↓
              </button>
              <button
                type="button"
                className="task-view-act"
                aria-label={`Rename ${v.name}`}
                title="Rename"
                disabled={busy}
                onClick={() => setNaming(v.id)}
              >
                ✎
              </button>
              <ConfirmButton
                compact
                className="task-view-act"
                title={`Delete ${v.name}`}
                disabled={busy}
                onConfirm={() => void run(() => api.remove(v.id))}
              >
                <CloseIcon size={11} aria-hidden="true" />
                <span className="visually-hidden">Delete {v.name}</span>
              </ConfirmButton>
            </li>
          ),
        )}
      </ul>
      {current && changed && (
        <div className="task-view-actions">
          <button
            type="button"
            className="task-pop-btn"
            disabled={busy}
            onClick={() => void run(() => api.update(current.id))}
          >
            Update view
          </button>
          <button
            type="button"
            className="task-pop-btn"
            disabled={busy}
            onClick={() => {
              api.apply(current);
              onChosen?.();
            }}
          >
            Reset to view
          </button>
        </div>
      )}
      {naming === "new" ? (
        <NameForm
          label="View name"
          busy={busy}
          onSubmit={(name) => void run(() => api.saveCurrent(name))}
          onCancel={() => setNaming(null)}
        />
      ) : (
        <div className="task-view-actions">
          <button
            type="button"
            className="task-pop-btn"
            disabled={views.length >= MAX_SAVED_VIEWS}
            title={
              views.length >= MAX_SAVED_VIEWS
                ? `At most ${MAX_SAVED_VIEWS} views can be saved`
                : undefined
            }
            onClick={() => setNaming("new")}
          >
            Save current view
          </button>
        </div>
      )}
      {error && (
        <div className="task-detail-error task-view-error" role="alert">
          Could not save: {error}
        </div>
      )}
    </div>
  );
}

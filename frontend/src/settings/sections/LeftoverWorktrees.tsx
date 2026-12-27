import { useCallback, useEffect, useState } from "react";
import { api } from "../../api/index.js";
import { useDashboardStore } from "../../store/index.js";
import { formatRelativeAge } from "../../relativeTime.js";
import { ConfirmButton } from "../../ui/ConfirmButton.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { describeError } from "../../lib/describeError.js";
import type {
  LeftoverCheckout,
  LeftoverFolder,
  LeftoverKind,
  LeftoverRemoveResponse,
} from "../../../../src/shared/leftover-worktrees.js";

// Issue #4682 — folders in a project's `.mullion-worktrees/`, on any host, that
// nothing owns any more and nothing removes by itself.

type Refusal = Extract<LeftoverRemoveResponse, { removed: false }>["reason"];

const KIND_LABEL: Record<LeftoverKind, string> = {
  worktree: "worktree",
  broken: "set aside as broken",
  "no-git": "not a worktree (no .git)",
  unreadable: "could not be read",
};

const REFUSAL_LABEL: Record<Refusal, string> = {
  dirty: "It has uncommitted changes.",
  conflicts: "It has merge conflicts.",
  detached: "It has commits that no branch holds.",
  "linked-root": ".mullion-worktrees is a link. Remove the folder by hand.",
  broken: "A repair set it aside; it may hold the only copy of uncommitted work.",
  unreadable: "It could not be read, so it may hold uncommitted work.",
  "bad-name": "That is not a folder this can remove.",
  "other-volume": "It contains another volume. Remove it by hand.",
  "volume-check-failed": "It could not be checked for another volume.",
  "in-use": "It is in use. Try again later.",
  "remove-failed": "Removal failed. It may be locked.",
  owned: "Something is using it again.",
  "not-found": "It is gone.",
  "host-updating": "The host is updating. Try again later.",
  "unknown-outcome": "The connection was lost: it may have been removed.",
  unreachable: "The host did not answer.",
  outdated: "The host's Mullion is too old.",
  error: "The host refused the request.",
};

const FORCEABLE = new Set<Refusal>(["dirty", "conflicts", "detached", "broken", "unreadable"]);

/** These leave the folder on the list; anything else is worth reading again. */
const STAYS = new Set<Refusal>([
  ...FORCEABLE,
  "linked-root",
  "other-volume",
  "volume-check-failed",
  "host-updating",
]);

function LeftoverRow({
  checkout,
  folder,
  zebra,
  onChanged,
}: {
  checkout: LeftoverCheckout;
  folder: LeftoverFolder;
  zebra: boolean;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; reason?: Refusal } | null>(null);

  const remove = async (force: boolean) => {
    setBusy(true);
    try {
      const { projectId, hostId } = checkout;
      const result = await api.removeLeftoverWorktree(projectId, hostId, folder.name, force);
      if (result.removed) {
        setError(null);
        await onChanged();
        return;
      }
      setError({ message: REFUSAL_LABEL[result.reason], reason: result.reason });
      if (!STAYS.has(result.reason)) await onChanged();
    } catch (err) {
      setError({ message: describeError(err, "Request failed — try again.") });
    } finally {
      setBusy(false);
    }
  };

  const details = [
    KIND_LABEL[folder.kind],
    folder.branch,
    folder.dirty ? "uncommitted changes" : null,
    folder.modifiedAt === null ? null : `changed ${formatRelativeAge(folder.modifiedAt)}`,
  ].filter(Boolean);

  return (
    <div className={`settings-info-row kept-worktree-row${zebra ? " zebra" : ""}`}>
      <span className="settings-info-key">
        {checkout.projectName} · <code>{folder.name}</code>
      </span>
      <span className="settings-info-value">
        <span className="kept-worktree-path" title={folder.path}>
          {folder.path}
        </span>
        <span className="kept-worktree-reason">{details.join(" · ")}</span>
        {error && <ErrorText>{error.message}</ErrorText>}
        <span className="kept-worktree-actions">
          <ConfirmButton
            title={`Remove ${folder.path} (any branch is kept)`}
            armedLabel="Confirm remove"
            disabled={busy}
            onConfirm={() => void remove(false)}
          >
            Remove
          </ConfirmButton>
          {error?.reason && FORCEABLE.has(error.reason) && (
            <ConfirmButton
              title={`Force-remove ${folder.path}, discarding uncommitted work in it`}
              armedLabel="Confirm force remove"
              disabled={busy}
              onConfirm={() => void remove(true)}
            >
              Force remove
            </ConfirmButton>
          )}
        </span>
      </span>
    </div>
  );
}

export function LeftoverWorktrees() {
  const hosts = useDashboardStore((s) => s.hosts);
  const [checkouts, setCheckouts] = useState<LeftoverCheckout[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.getLeftoverWorktrees();
      setCheckouts(result.checkouts);
      setError(null);
    } catch (err) {
      setError(describeError(err, "Could not list leftover folders."));
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set after the request
    void load();
  }, [load]);

  if (checkouts.length === 0 && !error) return null;
  const hostIds = [...new Set(checkouts.map((c) => c.hostId))];

  return (
    <>
      <div className="storage-subhead">Leftover worktree folders</div>
      {error && <ErrorText>{error}</ErrorText>}
      {hostIds.map((hostId) => (
        <div key={hostId}>
          <div className="storage-subhead">
            {hosts.find((h) => h.id === hostId)?.name ?? hostId}
          </div>
          <div className="settings-info-table">
            {checkouts
              .filter((c) => c.hostId === hostId)
              .map((checkout) =>
                checkout.status === "ok" ? (
                  checkout.folders.map((folder, i) => (
                    <LeftoverRow
                      key={`${checkout.projectId}:${folder.name}`}
                      checkout={checkout}
                      folder={folder}
                      zebra={i % 2 === 0}
                      onChanged={load}
                    />
                  ))
                ) : (
                  <div key={checkout.projectId} className="settings-info-row">
                    <span className="settings-info-key">{checkout.projectName}</span>
                    <span className="settings-info-value">
                      <ErrorText>
                        Not listed: {REFUSAL_LABEL[checkout.status]}{" "}
                        {checkout.status === "error" ? checkout.message : ""}
                      </ErrorText>
                    </span>
                  </div>
                ),
              )}
          </div>
        </div>
      ))}
      <div className="settings-footer-note">
        Folders in <code>.mullion-worktrees/</code> that no task, session, preview or handoff owns.
        Nothing removes them by itself. Removing one keeps its branch.
      </div>
    </>
  );
}

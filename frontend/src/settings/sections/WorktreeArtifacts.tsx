import type { ProbeMeta, WorktreeArtifactId, WorktreeArtifactStatus } from "../../api/index.js";
import {
  WORKTREE_ARTIFACT_IDS,
  WORKTREE_ARTIFACT_OPT_INS,
} from "../../../../src/shared/constants.js";
import { Toggle, TextInput } from "../../ui/primitives.js";
import { formatBytes } from "../../formatBytes.js";
import { useDashboardStore } from "../../store/index.js";

// Issue #3949 — rebuildable build output inside worktrees that are kept
// (a live session, an open task, a merged branch still open). Whole-worktree
// removal skips these; this reclaims the output alone. Opt-in per directory
// type, aggressive cleanup only.

const LABEL: Record<WorktreeArtifactId, string> = {
  target: "target/ (Cargo build output)",
  "src-tauri-target": "src-tauri/target/ (Tauri build output)",
  "node-modules": "node_modules/",
  next: ".next/",
  turbo: ".turbo/",
  dist: "dist/",
  build: "build/",
};

const REASON_LABEL = { merged: "branch merged or gone", idle: "idle" } as const;

export function WorktreeArtifacts({
  status,
}: {
  status: (WorktreeArtifactStatus & ProbeMeta) | null;
}) {
  const settings = useDashboardStore((s) => s.settings);
  const updateSettings = useDashboardStore((s) => s.updateSettings);
  const optIns = settings.diskCleanup.optIns;
  const anyOptedIn = WORKTREE_ARTIFACT_IDS.some((id) =>
    optIns.includes(WORKTREE_ARTIFACT_OPT_INS[id]),
  );
  // Nothing to offer, and nothing opted in that a stale setting could be cleared from.
  if (!status?.available && !anyOptedIn) return null;
  const bytesOf = (id: WorktreeArtifactId) =>
    status?.available ? (status.byType.find((t) => t.id === id)?.bytes ?? 0) : 0;
  const shown = WORKTREE_ARTIFACT_IDS.filter(
    (id) => bytesOf(id) > 0 || optIns.includes(WORKTREE_ARTIFACT_OPT_INS[id]),
  );
  const worktrees = status?.available ? status.worktrees : [];
  if (shown.length === 0 && worktrees.length === 0) return null;
  return (
    <div data-testid="worktree-artifacts">
      <div className="storage-subhead">
        Build output in kept worktrees
        {status?.available && status.totalBytes > 0 && ` · ${formatBytes(status.totalBytes)}`}
      </div>
      <div className="settings-info-table">
        {shown.map((id) => {
          const optIn = WORKTREE_ARTIFACT_OPT_INS[id];
          const on = optIns.includes(optIn);
          return (
            <div key={id} className="settings-info-row">
              <span className="settings-info-key">{LABEL[id]}</span>
              <span className="settings-info-value">
                {formatBytes(bytesOf(id))}{" "}
                <Toggle
                  size="small"
                  on={on}
                  ariaLabel={`Also remove ${LABEL[id]} from kept worktrees`}
                  onChange={(next) =>
                    updateSettings({
                      diskCleanup: {
                        optIns: next
                          ? [...optIns.filter((x) => x !== optIn), optIn]
                          : optIns.filter((x) => x !== optIn),
                      },
                    })
                  }
                />
              </span>
            </div>
          );
        })}
        <div className="settings-info-row">
          <span className="settings-info-key">Idle for at least (days)</span>
          <span className="settings-info-value">
            <TextInput
              small
              type="number"
              min={1}
              max={365}
              aria-label="Days a worktree must be idle before its build output is removed"
              value={settings.diskCleanup.worktreeArtifactIdleDays}
              onChange={(event) => {
                const days = Math.round(Number(event.target.value));
                if (Number.isFinite(days) && days >= 1 && days <= 365) {
                  updateSettings({ diskCleanup: { worktreeArtifactIdleDays: days } });
                }
              }}
            />
          </span>
        </div>
      </div>
      {worktrees.length > 0 && (
        <ul className="settings-footer-note" data-testid="worktree-artifacts-list">
          {worktrees.map((worktree) => (
            <li key={worktree.path}>
              {worktree.projectName} / {worktree.slug} · {REASON_LABEL[worktree.reason]} ·{" "}
              {worktree.dirs
                .map((d) => `${LABEL[d.id].split(" ")[0]} ${formatBytes(d.bytes)}`)
                .join(", ")}
            </li>
          ))}
        </ul>
      )}
      <div className="settings-footer-note">
        Only directories git ignores are removed, and only from worktrees that no session, task or
        process is using and nothing has touched in the last 10 minutes: idle ones, or ones whose
        branch is merged or gone. The checkout and its tracked files are never touched, and the
        output is rebuilt by the next build or install. Aggressive cleanup only.
      </div>
    </div>
  );
}

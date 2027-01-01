import type { ProbeMeta, WorktreeArtifactId, WorktreeArtifactStatus } from "../../api/index.js";
import {
  WORKTREE_ARTIFACT_IDS,
  WORKTREE_ARTIFACT_OPT_INS,
} from "../../../../src/shared/constants.js";
import { Toggle, TextInput } from "../../ui/primitives.js";
import { formatBytes } from "../../formatBytes.js";
import { useDashboardStore } from "../../store/index.js";
import { CleanupOptionGroup, CleanupOptionRow } from "./CleanupOptionRow.js";
import { settingRange } from "../../../../src/shared/settings-rules.js";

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

const idleDays = settingRange("diskCleanup.worktreeArtifactIdleDays");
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
  if (!status && !anyOptedIn) return null;
  const bytesOf = (id: WorktreeArtifactId) =>
    status ? (status.byType.find((t) => t.id === id)?.bytes ?? 0) : 0;
  const shown = WORKTREE_ARTIFACT_IDS.filter(
    (id) => bytesOf(id) > 0 || optIns.includes(WORKTREE_ARTIFACT_OPT_INS[id]),
  );
  const worktrees = status ? status.worktrees : [];
  if (shown.length === 0 && worktrees.length === 0) return null;
  return (
    <div data-testid="worktree-artifacts">
      <CleanupOptionGroup
        title={`Build output in kept worktrees${
          status && status.totalBytes > 0 ? ` · ${formatBytes(status.totalBytes)}` : ""
        }`}
      >
        {shown.map((id) => {
          const optIn = WORKTREE_ARTIFACT_OPT_INS[id];
          const on = optIns.includes(optIn);
          return (
            <CleanupOptionRow
              key={id}
              label={LABEL[id]}
              size={formatBytes(bytesOf(id))}
              control={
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
              }
            />
          );
        })}
        <CleanupOptionRow
          label="Idle for at least"
          note={
            <>
              Only directories git ignores go, from worktrees nothing has used or touched in the
              last 10 minutes: idle this long, or whose branch is merged or gone. Tracked files are
              never touched; the next build or install rebuilds the output.
            </>
          }
          setting={
            <span className="storage-option-days">
              <TextInput
                small
                type="number"
                {...idleDays}
                aria-label="Days a worktree must be idle before its build output is removed"
                value={settings.diskCleanup.worktreeArtifactIdleDays}
                onChange={(event) => {
                  const days = Math.round(Number(event.target.value));
                  if (Number.isFinite(days) && days >= idleDays.min && days <= idleDays.max) {
                    updateSettings({ diskCleanup: { worktreeArtifactIdleDays: days } });
                  }
                }}
              />{" "}
              days
            </span>
          }
          detailsLabel={`${String(worktrees.length)} ${worktrees.length === 1 ? "worktree" : "worktrees"}`}
          details={
            worktrees.length > 0 && (
              <ul className="storage-option-list" data-testid="worktree-artifacts-list">
                {worktrees.map((worktree) => (
                  <li key={worktree.path}>
                    <span title={worktree.path}>
                      {worktree.projectName} / {worktree.slug} · {REASON_LABEL[worktree.reason]}
                    </span>
                    <span>
                      {worktree.dirs
                        .map((d) => `${LABEL[d.id].split(" ")[0]} ${formatBytes(d.bytes)}`)
                        .join(", ")}
                    </span>
                  </li>
                ))}
              </ul>
            )
          }
        />
      </CleanupOptionGroup>
    </div>
  );
}

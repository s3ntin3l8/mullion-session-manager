import type { ReactNode } from "react";
import type { OptInId } from "../../../../src/shared/constants.js";
import { Toggle } from "../../ui/primitives.js";
import { useDashboardStore } from "../../store/index.js";

/**
 * One row of Settings → Storage's "Aggressive cleanup options": a label with a
 * short note under it, an optional setting of its own (an age limit), the size
 * it frees, and its control, on a grid so every row's size and toggle line up.
 * `details` folds a list (images, worktrees, per-project sizes) under the row.
 */
export function CleanupOptionRow({
  label,
  note,
  setting,
  size,
  control,
  details,
  detailsLabel,
  testId,
}: {
  label: ReactNode;
  note?: ReactNode;
  setting?: ReactNode;
  size?: ReactNode;
  control?: ReactNode;
  details?: ReactNode;
  detailsLabel?: string;
  testId?: string;
}) {
  return (
    <div className="storage-option" data-testid={testId}>
      <div className="storage-option-label">
        <span>{label}</span>
        {note && <span className="storage-option-note">{note}</span>}
      </div>
      <div className="storage-option-setting">{setting}</div>
      <div className="storage-option-size">{size}</div>
      <div className="storage-option-control">{control}</div>
      {details && (
        <details className="storage-option-details">
          <summary>{detailsLabel ?? "Details"}</summary>
          {details}
        </details>
      )}
    </div>
  );
}

/** A group heading inside the options table ("Docker", "Caches", …). */
export function CleanupOptionGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="storage-option-group" role="group" aria-label={title}>
      <div className="storage-option-group-title">{title}</div>
      {children}
    </div>
  );
}

/** The toggle for one id in `settings.diskCleanup.optIns`. */
export function OptInToggle({ id, ariaLabel }: { id: OptInId; ariaLabel: string }) {
  const diskCleanup = useDashboardStore((s) => s.settings.diskCleanup);
  const optIns = diskCleanup.optIns;
  const updateSettings = useDashboardStore((s) => s.updateSettings);
  return (
    <Toggle
      size="small"
      on={optIns.includes(id)}
      ariaLabel={ariaLabel}
      onChange={(on) =>
        updateSettings({
          diskCleanup: {
            ...diskCleanup,
            optIns: on ? [...optIns.filter((x) => x !== id), id] : optIns.filter((x) => x !== id),
          },
        })
      }
    />
  );
}

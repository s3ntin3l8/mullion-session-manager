import { NoticeBanner } from "./NoticeBanner.js";
import { useDashboardStore } from "./store/index.js";
import { WarningTriangleIcon } from "./ui/icons.js";

// #4427 — a layout save was refused because another window saved first. Listed
// per workspace, since the refused save can be the one flushed on leaving it.
export function LayoutConflictBanner() {
  const conflicts = useDashboardStore((s) => s.layoutConflicts);
  const workspaces = useDashboardStore((s) => s.workspaces);
  const resolve = useDashboardStore((s) => s.resolveLayoutConflict);
  return workspaces
    .filter((w) => conflicts[w.id])
    .map((w) => (
      <NoticeBanner
        key={w.id}
        icon={<WarningTriangleIcon size={16} style={{ color: "var(--o)", flexShrink: 0 }} />}
        title={`"${w.name}" was changed in another window`}
        subtext="your layout was not saved"
        actions={[
          { label: "Load that version", onClick: () => void resolve(w.id, "load") },
          { label: "Keep mine", onClick: () => void resolve(w.id, "keep") },
        ]}
      />
    ));
}

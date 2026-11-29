import { CloseIcon } from "./ui/icons.js";
import { Skeleton } from "./ui/Skeleton.js";

// Settings-specific Suspense fallback — the modal shell so clicking the
// gear icon shows the panel's shape while the chunk loads, rather than
// nothing happening for a beat. The backdrop stays clickable (onClose),
// matching Settings.tsx's own click-outside-to-close, so a slow chunk
// load doesn't strand the user unable to dismiss it.
//
// Issue #1885 — a centered spinner in an empty box tells you nothing
// about the nav rail and the section body that are about to land. Bones
// in those two columns keep the shape. The modal body is hidden, so it
// does not carry aria-busy: a busy state on an aria-hidden node is never
// exposed. The status is a sibling of that body (not under aria-busy) and
// is clipped off screen so the shell doesn't grow a visible "Loading…"
// next to its title. The dialog stays unmarked too — it contains the
// status, and a busy ancestor would defer the announcement.
//
// `page`: the phone, where Settings is a page above the tab bar and not a
// dialog (SettingsShell's `modal={false}`), so the shell has no close button
// to flash before the real one arrives without it.
export function SettingsLoadingFallback({
  onClose,
  page = false,
}: {
  onClose: () => void;
  page?: boolean;
}) {
  return (
    <div className="settings-backdrop" onClick={onClose}>
      <div
        className={`settings-modal${page ? " settings-page" : ""}`}
        onClick={(e) => e.stopPropagation()}
        role={page ? "region" : "dialog"}
        aria-modal={page ? undefined : "true"}
        aria-label="Settings"
      >
        <div className="settings-modal-header">
          <h2 className="settings-modal-title">Settings</h2>
          {!page && (
            <button
              className="settings-modal-close"
              style={{ marginLeft: "auto" }}
              onClick={onClose}
              aria-label="Close settings"
            >
              <CloseIcon size={15} />
            </button>
          )}
        </div>
        <span className="visually-hidden" role="status">
          Loading settings
        </span>
        <div className="settings-modal-body" aria-hidden="true">
          <div className="settings-nav">
            <div className="settings-nav-items">
              <div className="ui-skeleton-stack">
                <Skeleton height={34} radius={9} />
                <Skeleton height={28} />
                <Skeleton height={28} />
                <Skeleton height={28} width="80%" />
                <Skeleton height={28} />
                <Skeleton height={28} width="70%" />
              </div>
            </div>
          </div>
          <div className="settings-content">
            <div className="settings-content-header">
              <div className="ui-skeleton-stack">
                <Skeleton width={160} height={16} />
                <Skeleton width="70%" height={12} />
              </div>
            </div>
            <div className="cmux-scroll settings-content-body">
              <div className="ui-skeleton-stack">
                <Skeleton height={48} radius={9} />
                <Skeleton height={48} radius={9} />
                <Skeleton height={48} radius={9} />
                <Skeleton height={48} radius={9} width="92%" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

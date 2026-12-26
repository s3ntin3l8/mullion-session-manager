import { describeCheckout } from "../lib/checkoutContext.js";
import type { CheckoutChoice } from "../hooks/useCheckoutTarget.js";
import { useDashboardStore } from "../store/index.js";

export interface CheckoutChipProps {
  projectId: number;
  /** The session whose checkout the view is bound to; null = project default. */
  sessionId: number | null;
  choice?: CheckoutChoice;
}

// The Files view's compact "where am I looking" label: host · checkout ·
// branch, plus the explicit switch between the followed session's checkout and
// the project's default one. (Source Control has the CheckoutPicker instead.)
export function CheckoutChip({ projectId, sessionId, choice }: CheckoutChipProps) {
  const project = useDashboardStore((s) => s.projects.find((p) => p.id === projectId));
  const session = useDashboardStore((s) =>
    sessionId === null ? null : (s.sessions.find((x) => x.id === sessionId) ?? null),
  );
  const hosts = useDashboardStore((s) => s.hosts);
  // The branch git itself reports for this checkout (kept fresh by the store's polling).
  const branch = useDashboardStore((s) =>
    sessionId === null ? s.gitStatuses[projectId]?.branch : s.sessionGitStatuses[sessionId]?.branch,
  );
  if (!project) return null;
  const info = describeCheckout(project, session, hosts, branch);
  const followed = choice?.followedSessionId ?? null;
  const selection = choice?.selection;
  // Source Control can be on a named host, which this view does not follow yet.
  const namedHost =
    selection?.kind === "host" && selection.hostId !== project.hostId
      ? (hosts.find((h) => h.id === selection.hostId)?.name ?? selection.hostId)
      : null;
  return (
    <>
      <div className="files-root-chip" data-host={info.hostId}>
        <span
          className="files-root-chip-label"
          title={info.cwd ? `${info.cwd} on ${info.hostName}` : info.hostName}
        >
          {info.label}
        </span>
        {followed !== null && choice && (
          <button
            type="button"
            className="git-panel-fetch-btn"
            onClick={() =>
              choice.onChange({ kind: selection?.kind === "session" ? "default" : "session" })
            }
          >
            {selection?.kind === "session" ? "Show project default" : "Show session checkout"}
          </button>
        )}
      </div>
      {namedHost && (
        <div className="sc-note">
          Files can&apos;t show {namedHost} yet: this is the project default.
        </div>
      )}
    </>
  );
}

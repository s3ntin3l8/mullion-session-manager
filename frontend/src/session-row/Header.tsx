import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ConfirmButton } from "../ui/ConfirmButton.js";
import { KebabMenu } from "../ui/KebabMenu.js";
import {
  BellIcon,
  BellOffIcon,
  ChevronDownIcon,
  CloseIcon,
  EyeIcon,
  GitBranchIcon,
  KillIcon,
  RenameIcon,
} from "../ui/icons.js";
import { TextInput } from "../ui/primitives.js";

// SessionRow's first two lines — the `.session-item-row` strip (status dot,
// agent logo/name, rename-in-place, git-details toggle, kebab menu,
// end-session button) and, below it, the meta line SessionRow builds (status
// word · host · branch, issue #3286). Extracted verbatim from SessionRow (PR 27 phase 2,
// Wave 5 of .claude/plans/can-we-do-a-warm-cocke.md).
//
// Rename state (`renaming`/`draftName`/the blur-suppression ref/the
// focus-on-mount effect) moved DOWN into local state here — unlike
// `gitLineExpanded`/`promoteOpen`/`endError`, which stayed at the top
// (SessionRow) level because something outside this row also reads them
// (the git-line's own visibility, the PromoteDialog sibling, the
// end-session error line) — nothing outside this component ever reads
// `renaming`/`draftName`. `onRename` is the one seam back out: it's the
// store's `renameSession` action, pre-bound to this session's id by
// SessionRow, so this component itself never touches the store directly
// (keeps it prop-driven and independently testable, matching
// GitLine/FileChanges/Chips' own shape).
//
// `dot`/`metaLine` come in as already-built JSX (SessionRow computes both
// from `session.sessionStatus`/`sessionStatusSeverity`/hookEmits — see that
// component's own comments) rather than this component re-deriving them,
// same "shared/coordinating derivation stays where multiple regions need
// it" reasoning as gitLineExpanded above; SessionRow's own outer wrapper div
// needs `statusEstimated`/`statusClass` (derived from the same session
// fields) for its own className independent of this row.
export interface HeaderProps {
  title: string;
  showCommand: boolean;
  agentLogo: string | null;
  showAgentFallback: boolean;
  agentBinary: string;
  dot: ReactNode;
  // Issue #3286 — the row's second line (status word · host · branch),
  // already built by SessionRow. Rendered BELOW the `.session-item-row`
  // strip, so the title on line 1 gets all the width the controls leave.
  metaLine: ReactNode;
  // Issue #3286 — this session's pane is in the current workspace. The
  // title is set in a heavier weight; the word "open" that used to sit in
  // the status group is gone. SessionRow's aria-label still says it.
  openInWorkspace?: boolean;
  // Issue #29 — the Runway quota chip for this session's agent, already
  // built by SessionRow (it owns the snapshot and the agent's CLI name) and
  // rendered right next to the agent's identity. It is a ReactNode, not
  // data, for the same reason `dot`/`metaLine` are: this component stays
  // prop-driven and never reads the store or the quota itself. Absent →
  // nothing is rendered at all.
  quotaBadge?: ReactNode;
  // Sidebar declutter — the chevron now toggles ALL of SessionRow's history
  // sections (session-row/Details.tsx: git/files/agents/said), not just git
  // as the surrounding prop names' history suggests (`alwaysExpandGit`/
  // `gitLineExpanded` kept as-is rather than renamed detail-generic — see
  // SessionRow's own comment). `hasDetails` is "is there ANYTHING to show",
  // computed across every section (SessionRow's `detailsAvailable`), which
  // is what actually decides whether the toggle renders at all.
  hasDetails: boolean;
  alwaysExpandGit: boolean;
  gitLineExpanded: boolean;
  onToggleGitLineExpanded: () => void;
  isTerminal: boolean;
  onOpenAsFloat?: () => void;
  onPromote: () => void;
  // Relaunch a session the host's reboot killed (SessionRow passes it only
  // for one that carries `interruptedAt`). Absent → no menu item.
  onRestore?: () => void;
  onRename: (value: string) => void;
  childCount: number;
  confirmBeforeKill: boolean;
  // #719 — per-session mute. `isMuted` is the live derived state and
  // `onToggleMute` the store action, both supplied by SessionRow (which owns
  // the session + store wiring) so this component stays prop-driven.
  isMuted: boolean;
  onToggleMute: () => void;
  // #3983 — pull-request watch indicator and checkable menu item.
  watchPr?: boolean;
  watchPrLabel?: string;
  watchPrTitle?: string;
  onToggleWatchPr?: () => void;
  // Named onConfirmEnd (not onEnd) deliberately: SessionRow's own `onEnd`
  // prop is the caller's raw ender (`() => void | Promise<void>`, per that
  // prop's own doc comment) — this is SessionRow's already-wrapped
  // `handleEnd`, a same-file, different-contract value one hop away. Same
  // name for both would be exactly the kind of one-character-diff trap this
  // split is supposed to make easier to review, not harder.
  onConfirmEnd: () => void;
  // The second kill control, offered only while the session has live children:
  // end it and them together (`?cascade=kill`).
  onConfirmEndWithChildren: () => void;
  // "Reveal in Git" — opens the right sidebar's Source Control view on this
  // session's branch. Absent → no menu item.
  onRevealInGit?: () => void;
}

export function Header({
  title,
  showCommand,
  agentLogo,
  showAgentFallback,
  agentBinary,
  dot,
  metaLine,
  openInWorkspace = false,
  quotaBadge,
  hasDetails,
  alwaysExpandGit,
  gitLineExpanded,
  onToggleGitLineExpanded,
  isTerminal,
  onOpenAsFloat,
  onPromote,
  onRestore,
  onRename,
  childCount,
  confirmBeforeKill,
  isMuted,
  onToggleMute,
  watchPr = false,
  watchPrLabel,
  watchPrTitle,
  onToggleWatchPr,
  onConfirmEnd,
  onConfirmEndWithChildren,
  onRevealInGit,
}: HeaderProps) {
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState("");
  const suppressBlurRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (renaming) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renaming]);

  const commitRename = () => {
    const value = draftName.trim();
    suppressBlurRef.current = true;
    setRenaming(false);
    if (!value) return;
    onRename(value);
  };

  return (
    <>
      <div className="session-item-row">
        {dot}
        {agentLogo && (
          <img src={agentLogo} alt="" width={14} height={14} className="session-agent-logo" />
        )}
        {showAgentFallback && <span className="session-agent-text">{agentBinary}</span>}
        {/* Whitespace-only text is not painted in a flex row, but it keeps
            the row's text content as separate words ("fake-agent.sh fix
            login", not "fake-agent.shfix login"), which is what the row's
            aria-label is checked against (#3286). Same before the meta line. */}
        {showAgentFallback && " "}
        {renaming ? (
          <TextInput
            small
            ref={renameInputRef}
            className="session-rename-input"
            value={draftName}
            // P10 — matches WorkspaceSwitcher.tsx's own rename inputs
            // (`.workspace-rename-input`): without this, clicking into the
            // field to place the cursor also bubbles up as a click on the
            // row and fires `onOpen`, same class of bug the row's `onKeyDown`
            // guard exists to prevent for the keyboard case.
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitRename();
              else if (e.key === "Escape") {
                suppressBlurRef.current = true;
                setRenaming(false);
              }
            }}
            onBlur={() => {
              if (!suppressBlurRef.current) commitRename();
              suppressBlurRef.current = false;
            }}
          />
        ) : (
          <span
            className={`session-name${showCommand ? " mono" : ""}${openInWorkspace ? " open" : ""}`}
            title={title}
            onDoubleClick={(e) => {
              e.stopPropagation();
              suppressBlurRef.current = false;
              setDraftName(title);
              setRenaming(true);
            }}
          >
            {title}
          </span>
        )}
        {/* Issue #29 — the Runway quota chip, next to the agent's identity:
        it answers "is this agent's provider out of quota?" without the
        operator having to open the row's details. It renders nothing at all
        when Runway has nothing to say (see QuotaBadge). */}
        {quotaBadge}
        {watchPr && (
          <span
            className="session-watch-pr-indicator"
            role="img"
            aria-label={watchPrLabel ?? "Watching pull request"}
            title={watchPrLabel ?? "Watching pull request"}
          >
            <EyeIcon size={11} />
          </span>
        )}
        {/* Sidebar declutter — was row 3's git-only toggle (issue #202); now
        gates every history section session-row/Details.tsx renders (git,
        files, agents, the agent's last message), not just git. `hasDetails`
        (SessionRow's own `detailsAvailable`) is "is there ANYTHING to show",
        computed across all those sections — "nothing to show" means no
        toggle at all, not one that expands to an empty row. Suppressed
        entirely when `alwaysExpandGit` is set (a caller with room to always
        show details) — there's nothing to toggle then. */}
        {hasDetails && !alwaysExpandGit && (
          <span className="session-row-control" onClick={(e) => e.stopPropagation()}>
            <button
              className="session-git-toggle"
              title={gitLineExpanded ? "Hide details" : "Show details"}
              aria-expanded={gitLineExpanded}
              onClick={onToggleGitLineExpanded}
            >
              <ChevronDownIcon
                size={11}
                className={gitLineExpanded ? "ws-group-chevron" : "ws-group-chevron collapsed"}
              />
            </button>
          </span>
        )}
        {!isTerminal && (
          <span className="session-row-control" onClick={(e) => e.stopPropagation()}>
            <KebabMenu
              menuPlacement="auto"
              title="More…"
              items={[
                ...(onRestore
                  ? [
                      {
                        key: "restore",
                        label: "Restore session",
                        onClick: onRestore,
                      } as const,
                    ]
                  : []),
                ...(onOpenAsFloat
                  ? [
                      {
                        key: "open-as-float",
                        label: "Open as new window",
                        onClick: onOpenAsFloat,
                      } as const,
                    ]
                  : []),
                {
                  key: "rename",
                  label: "Rename",
                  icon: <RenameIcon size={14} style={{ color: "var(--muted)" }} />,
                  onClick: () => {
                    suppressBlurRef.current = false;
                    setDraftName(title);
                    setRenaming(true);
                  },
                } as const,
                {
                  key: "promote",
                  label: "Promote to worktree…",
                  icon: <GitBranchIcon size={14} style={{ color: "var(--muted)" }} />,
                  onClick: onPromote,
                  // Opens the promote dialog, which traps focus itself.
                  opensOverlay: true,
                } as const,
                ...(onRevealInGit
                  ? [
                      {
                        key: "reveal-in-git",
                        label: "Reveal in Git",
                        icon: <GitBranchIcon size={14} style={{ color: "var(--muted)" }} />,
                        onClick: onRevealInGit,
                      } as const,
                    ]
                  : []),
                ...(onToggleWatchPr
                  ? [
                      {
                        key: "watch-pr",
                        role: "menuitemcheckbox" as const,
                        checked: watchPr,
                        label: "Watch pull request",
                        icon: (
                          <EyeIcon
                            size={14}
                            style={{ color: watchPr ? "var(--c)" : "var(--muted)" }}
                          />
                        ),
                        title: watchPrTitle,
                        onClick: onToggleWatchPr,
                      },
                    ]
                  : []),
                {
                  key: "mute",
                  label: isMuted ? "Unmute notifications" : "Mute notifications",
                  icon: isMuted ? (
                    <BellOffIcon size={14} style={{ color: "var(--muted)" }} />
                  ) : (
                    <BellIcon size={14} style={{ color: "var(--muted)" }} />
                  ),
                  onClick: onToggleMute,
                } as const,
              ]}
            />
          </span>
        )}
        {!isTerminal && (
          <span className="session-row-control" onClick={(e) => e.stopPropagation()}>
            <ConfirmButton
              title={
                childCount > 0
                  ? `End this session — ${childCount} running child session${childCount === 1 ? "" : "s"} will keep running independently`
                  : "End this session (the program will be terminated)"
              }
              onConfirm={onConfirmEnd}
              allowDoubleClickConfirm
              // Phase 5 (Track B, issue #196 5.6) — always require the
              // arm-then-confirm step when this session has live children,
              // regardless of the global "confirm before kill" setting.
              // Ending it always defaults to detach (see killSession), never
              // a silent cascade-kill, but a user with that setting off
              // should still see the child count before it fires — that's
              // the one thing skipConfirm would otherwise skip entirely.
              skipConfirm={!confirmBeforeKill && childCount === 0}
            >
              <CloseIcon size={11} />
            </ConfirmButton>
            {childCount > 0 && (
              <ConfirmButton
                title={`End this session and its ${childCount} running child session${childCount === 1 ? "" : "s"}`}
                onConfirm={onConfirmEndWithChildren}
                allowDoubleClickConfirm
              >
                <KillIcon size={11} />
              </ConfirmButton>
            )}
          </span>
        )}
      </div>{" "}
      {metaLine}
    </>
  );
}

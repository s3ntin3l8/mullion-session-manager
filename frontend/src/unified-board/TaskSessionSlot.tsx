import type { Session } from "../api/index.js";
import type { ResolvedTheme } from "../store/index.js";
import {
  STATUS_PRESENTATION,
  formatStatusLabel,
  rowClassNameForSeverity,
} from "../sessionStatus.js";
import { resolveAgentLogo } from "../cliLogos.js";
import { SetupBadge } from "../ui/SetupBadge.js";
import { BotIcon, TerminalPromptIcon } from "../ui/icons.js";

// Split out of UnifiedBoard.tsx (Wave 5 / PR 28 of
// .claude/plans/can-we-do-a-warm-cocke.md) — a compact, non-SessionRow strip
// nested on a task card (unlike the ad-hoc lane's own LaneCard.tsx, which
// reuses SessionRow verbatim — SessionRow's git/kill/rename/promote/subagent
// surface is far too heavy for a ~250px task column). `session` is
// `undefined` only once the linked id is fully reaped off the backend's own
// session list (GET /api/sessions returns killed rows too — see
// boardLanes.ts's adhocSessionsByColumn's own `status === "killed"` filter,
// which would be dead code otherwise — so a killed-but-not-yet-reaped session
// still resolves here and renders the live path below with an "exited"
// presentation, tinted via .status-exited, not this "ended" chip). Since
// Task.sessionId/reviewSessionId are never cleared server-side, the chip is
// still the common eventual state for any completed task — just not the
// immediate one.
export function TaskSessionSlot({
  session,
  role,
  theme,
  onOpenSession,
  round = null,
  model = null,
  agentName = null,
  status = null,
}: {
  session: Session | undefined;
  role: "worker" | "review";
  theme: ResolvedTheme;
  onOpenSession: (session: Session) => void;
  /** #4177 — the worker session's round name, said instead of the role. */
  round?: string | null;
  model?: string | null;
  /** The agent the logo stands for, said in the accessible name (#4385). */
  agentName?: string | null;
  /** Said in place of the session's status; "" says none. */
  status?: string | null;
}) {
  const name = round ?? role;
  if (!session) {
    return (
      <span className="task-card-session-strip is-gone">
        <TerminalPromptIcon size={11} />
        {name} · ended
      </span>
    );
  }

  const presentation = STATUS_PRESENTATION[session.sessionStatus];
  const logo = resolveAgentLogo(session.command, theme);
  const label = status ?? formatStatusLabel(presentation, session.sessionStatusDetail);
  const tint = rowClassNameForSeverity(session.sessionStatusSeverity);

  const open = () => onOpenSession(session);

  // Deliberately NOT draggable.
  //
  // Hermes review caught a real bug in an earlier version of this component:
  // it WAS draggable with this same MIME, on the (wrong) assumption that
  // dropping it anywhere had no reachable target while the board is open.
  // The ad-hoc lane's own LaneCard.tsx, elsewhere in this same board, accepts
  // exactly this MIME for its own reorder — dragging this strip onto a lane
  // card highlighted it as a valid target, silently no-op'd the reorder
  // (task-linked ids are excluded from every lane column), and a completed
  // drag on some browsers still fires a plain click on the source element,
  // which then opened the session and kicked the user out of the board —
  // a misleading affordance actively doing the wrong thing, not a harmlessly
  // dead one. Simplest correct fix: don't make it draggable at all.
  //
  // The strip is a container with ONE real <button> inside it, so keyboard and
  // screen-reader users can open the session (it used to be mouse-only because
  // it sat inside the card's own role="button"; the card root is a plain
  // container now, see TaskCard.tsx). The strip itself cannot be the button:
  // the setup badge is a button of its own and must not nest inside one. The
  // container keeps the click so the whole strip stays a pointer target; the
  // inner button has no handler, its Enter/Space click bubbles to it. The
  // button's accessible name is its visible text ("CI fix · Working"): an
  // aria-label that differs from the visible text fails WCAG 2.5.3 (axe
  // label-content-name-mismatch), and the role is part of the visible text.
  return (
    // The click handler is a pointer convenience: the inner button is the keyboard path and its click bubbles here.
    <span
      className={`task-card-session-strip${tint ? ` ${tint}` : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        open();
      }}
    >
      <button
        type="button"
        className="task-card-session-strip-open"
        title={`${name}${label && `: ${label}`}${model ? ` · ${model}` : ""}`}
      >
        <span className="session-dot-wrap">
          <span className={`session-dot-${presentation.tone}`} />
        </span>
        {logo ? (
          <img src={logo} alt="" className="task-card-session-strip-logo" />
        ) : (
          <BotIcon size={10} />
        )}
        {/* Hermes review — role lived only in title/aria-label, which a
            non-focusable span with no role doesn't reliably expose to screen
            readers. Putting it in the visible text too matches the "ended"
            chip above, which already reads "worker · ended". */}
        {/* One line: when space is short the status is cut first (#4177). */}
        <span className={`task-card-session-strip-label${status === null ? "" : " is-wrapping"}`}>
          <span className="task-card-session-strip-name">{name}</span>
          {label && <span className="task-card-session-strip-status"> · {label}</span>}
        </span>
        {agentName && <span className="visually-hidden">, agent {agentName}</span>}
      </button>
      <SetupBadge sessionId={session.id} status={session.setupStatus} />
    </span>
  );
}

import { Fragment } from "react";
import type { DockControl, Session } from "../api/index.js";
import {
  ContainerIcon,
  GlobeIcon,
  RefreshIcon,
  KillIcon,
  PlayTriangleIcon,
  WarningTriangleIcon,
} from "../ui/icons.js";
import { CustomSelect } from "../ui/CustomSelect.js";
import type { CustomSelectOption } from "../ui/CustomSelect.js";
import { KebabMenu } from "../ui/KebabMenu.js";
import type { DockerStatusPresentation } from "../dockerServiceStatus.js";
import { isStartable } from "../dockerServiceStatus.js";
import { imagePillLabel } from "./dockHelpers.js";
import { DockBranchPreviews } from "./DockBranchPreviews.js";
import { INSTALLING_LABEL } from "../lib/setupHint.js";
import type { DockBranchPreview } from "./useDockProject.js";

// A single dock RAIL ROW — extracted from DockColumn's own render loop
// (Wave 5 / PR 28 of .claude/plans/can-we-do-a-warm-cocke.md), then reduced
// to header-only content by the dock master-detail rework
// (.claude/plans/another-dock-item-to-imperative-treasure.md): the terminal
// that used to render inside this component whenever `running` was truthy
// now lives once per column, in DockLogPane.tsx, showing whichever row is
// selected. Deliberately presentational: every value that depends on
// DockColumn's own state (armed-kill, check-status messages, the
// worktree/branch selector's resolved value, docker update availability,
// selection) is computed by the caller's map loop and passed in as a prop,
// and every action (select, toggle-stream, worktree switch, docker
// check-update/pull-restart) is a callback already bound to this control.
//
// Click semantics split in two, where a single header click used to do
// both and — per this repo's own U8/P10 findings — could kill a running
// dev server with one unconfirmed click:
//   - clicking the row body SELECTS it (and, per DockColumn's own onSelect
//     handler, starts its stream if it's off — "wanting to read a log is
//     why you clicked" is the stated assumption, not an accident);
//   - clicking the trailing "logs on"/"logs off" tag TOGGLES the stream,
//     independent of selection, and is where the arm-then-confirm kill
//     flow (`armed`/`confirmBeforeKill`, useArmedKill in DockColumn) lives.
export function DockMonitor({
  control,
  running,
  runHostLabel = null,
  selected,
  showSelector,
  selectedValue,
  worktreeOptions,
  onWorktreeChange,
  onOpenInBrowser = null,
  updateAvailable,
  dockerStatus,
  held = false,
  checkStatus,
  portConflict,
  onOpenHolder,
  onStopHolderAndStart,
  armed,
  confirmBeforeKill,
  onSelect,
  onToggleStream,
  pinned,
  canShowSecondPane,
  onTogglePin,
  onCheckUpdate,
  onServiceRestart,
  onServiceStop,
  onServiceStart,
  installing = false,
  branchPreviews = [],
  onOpenSession,
}: {
  control: DockControl;
  running: Session | undefined;
  // #3556 — the host the running session is on, from the session itself (not
  // the Dock's host selector); null hides the badge.
  runHostLabel?: string | null;
  // Whether this row's identity (dockRowKey, dockHelpers.ts) is BOTH this
  // row's own project's current selection AND that project is the dock's
  // ACTIVE one (unified-rail dock rework — DockProjectGroup passes
  // `isActive && selectedKey === rowKey`, not the bare per-project
  // selection) — drives both the visual highlight and `aria-selected`.
  // Never derived locally: DockProjectGroup owns selection so it can
  // reconcile it against the live control/session list on every render
  // (see its own selection-state comment).
  selected: boolean;
  showSelector: boolean;
  selectedValue: string;
  worktreeOptions: CustomSelectOption[];
  onWorktreeChange: (newValue: string) => void;
  // #3589 — opens this row's dev server in the built-in browser (the Preview
  // menu's "Dev server" address); null hides the button.
  onOpenInBrowser?: (() => void) | null;
  updateAvailable: boolean;
  dockerStatus: DockerStatusPresentation | null;
  // PR2b — this control briefly vanished from discovery (a compose recreate
  // deletes the old container before the new one appears) and is being held
  // across that gap rather than unmounted, so sibling rows don't resize —
  // see holdVanishedDockerControls' own doc comment (dockHelpers.ts).
  // `dockerStatus` is stale while held (frozen at whatever it was before the
  // container vanished), so the container-state label below overrides it
  // with an honest "recreating…" instead. Hermes review on PR #1176 —
  // `control.docker` is that same frozen snapshot, so every per-service
  // action (kebab items, select, stream toggle) would resolve against a
  // container the backend's discovery no longer knows about and 404; the
  // row, tag, and kebab all go inert while held, not just cosmetically dim.
  held?: boolean;
  checkStatus: { message: string; isError: boolean } | undefined;
  // Issue #2069 — the last start was refused because the control's port is
  // taken; `holderSessionId` is set when a Mullion session holds it, which
  // is what makes the two actions below offerable.
  portConflict?: { port: number; holderSessionId?: number; message: string };
  onOpenHolder?: () => void;
  onStopHolderAndStart?: () => void;
  armed: boolean;
  confirmBeforeKill: boolean;
  onSelect: () => void;
  onToggleStream: () => void;
  // Issue #1239 — whether THIS row is the dock's current cross-project pin
  // (`isPinOwner && pinnedRowKey === rowKey`, unified-rail dock rework —
  // DockProjectGroup passes this, not a bare local `pinnedKey`) — drives
  // the pin affordance's own visual state, never derived locally — same
  // "the owner reconciles it against the live row set, this component just
  // renders what it's told" posture as `selected` above.
  pinned: boolean;
  // Whether the DOCK (not this row's own project) currently has room to
  // render the second (pinned) `DockLogPane` — a single shared width fact
  // since the unified-rail dock rework (Dock.tsx's own `canShowSecondPane`),
  // no longer a per-column one. Used only to render a DIMMED variant of the
  // pin affordance on the pinned row when the dock is too narrow (the pin
  // itself is never cleared for this — see Dock.tsx's own
  // `canShowSecondPane` doc comment). Irrelevant to every OTHER row: the pin
  // affordance is hidden outright on `selected` and otherwise unaffected by
  // width regardless of `pinned`.
  canShowSecondPane: boolean;
  onTogglePin: () => void;
  onCheckUpdate: () => void;
  onServiceRestart: () => void;
  onServiceStop: () => void;
  onServiceStart: () => void;
  // #3588 — the start is waiting for the project's setup recipe.
  installing?: boolean;
  // #3588 — the preview control's branch-preview runs, listed under the row.
  branchPreviews?: DockBranchPreview[];
  onOpenSession?: (session: Session) => void;
}) {
  // Issue #1240 — a control synthesized for a session whose own control
  // dropped out of discovery (Dock.tsx's `orphanControls`). Its `id` is set
  // to the session's own `docker-logs:<containerName>` name directly — the
  // SAME shape dockerSessionIdentity (dockHelpers.ts) now recognizes, and
  // mirrors that function's own check exactly (both the `source === "docker"`
  // guard and the id-prefix check), for two independent reasons:
  //
  // - Deliberately NOT `!control.docker` alone — Dock.tsx's
  //   `reconstructedEphemeralControls` (a live stack action surviving a
  //   workspace switch) ALSO constructs a `source: "docker"` control with
  //   no `.docker` field, for a completely unrelated reason. That
  //   reconstructed control's own id is always a
  //   `docker-stack:<composeProject>` session name (stackSessionName,
  //   routes/projects.ts) — a different, non-overlapping prefix — so the id
  //   check alone already never misclassifies it as orphaned.
  // - The `source === "docker"` guard is still required on TOP of the id
  //   check, though: docs/dock.md documents a `.crs/dock.json` control's own
  //   `id` as a supported override escape hatch, and dockerSessionIdentity's
  //   own "never collides" test (dockHelpers.test.ts) crafts exactly such a
  //   control with `id: "docker-logs:<containerName>"` but `source`
  //   undefined. Without this guard, that ordinary, working config control
  //   would render with the orphaned warning icon/border/aria-label for no
  //   reason — and if a real orphaned session of the same name existed
  //   too, both rows would even share a React `key`.
  const orphaned = control.source === "docker" && control.id.startsWith("docker-logs:");
  // The trailing tag's own words. The accessible name has to contain them
  // (#3357): "click to start log streaming" does not contain "off".
  const streamLabel = armed
    ? "confirm?"
    : control.docker
      ? running
        ? "logs on"
        : "logs off"
      : running
        ? "on"
        : "off";
  const worktreeLabel =
    worktreeOptions.find((option) => option.value === selectedValue)?.label ?? "";
  const worktreeName = worktreeLabel
    ? `${control.title} worktree: ${worktreeLabel}`
    : `${control.title} worktree`;
  // Same order as the header's visible text, so the hidden open button's
  // name contains what the row shows (#3106 / #3357). Phrases that are not
  // on screen (why a held or orphaned row is inert, "selected") go last,
  // where they cannot split that run.
  const openLabel = [
    held ? "recreating…" : (dockerStatus?.label ?? null),
    control.title,
    runHostLabel ? `on ${runHostLabel}` : null,
    showSelector && worktreeLabel ? worktreeLabel : null,
    control.docker ? imagePillLabel(control.docker) : null,
    portConflict?.message ?? null,
    portConflict && portConflict.holderSessionId !== undefined && onOpenHolder
      ? "Open holder"
      : null,
    portConflict && portConflict.holderSessionId !== undefined && onStopHolderAndStart
      ? "Stop holder and start"
      : null,
    installing ? INSTALLING_LABEL : null,
    checkStatus?.message ?? null,
    streamLabel,
    !selected && !held ? (pinned ? "pinned" : "pin") : null,
    held ? "actions unavailable" : null,
    orphaned ? "orphaned, no matching service" : null,
    selected ? "selected" : null,
  ]
    .filter((part) => part !== null && part !== "")
    .join(", ");
  return (
    <Fragment>
      <div
        className={`dock-monitor${selected ? " dock-monitor--selected" : ""}${orphaned ? " dock-monitor--orphaned" : ""}`}
        // #3357 — a plain container, not a role="button". The row holds a
        // worktree picker, a preview button, a kebab and the log/pin tags,
        // and a control inside a control is axe's nested-interactive.
        // Pointers still select by clicking anywhere (onClick below; each
        // nested control stops its own click). Keyboard users get the one
        // real button below, first in tab order. A held row stays in tab
        // order but inert: the button is aria-disabled and onClick is unset,
        // so Enter/Space does not select a container discovery no longer knows.
        onClick={held ? undefined : onSelect}
      >
        <button
          type="button"
          className="visually-hidden row-open-btn dock-monitor-open"
          aria-disabled={held || undefined}
          aria-label={openLabel}
        />
        <div
          className="dock-monitor-header"
          style={{ cursor: held ? "default" : "pointer" }}
          title={
            held ? "Container is recreating — actions unavailable until it settles" : undefined
          }
        >
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              // `held` overrides dockerStatus's own color: control.docker is
              // a frozen snapshot from before the container vanished, so
              // dockerStatus (derived from it by the caller) is stale, not
              // current — the dim "recreating…" dot below is the honest
              // read, not whatever state the container happened to be in
              // right before it was removed.
              background: held
                ? "var(--dim)"
                : dockerStatus
                  ? `var(${dockerStatus.colorToken})`
                  : running
                    ? "var(--g)"
                    : "var(--dim)",
              flexShrink: 0,
            }}
            // The dock-monitor-tag "logs on"/"logs off" text at the end of
            // this header labels the log-STREAM session; this dot instead
            // reflects the CONTAINER's own state, which needs its own
            // accessible label (sessionStatus.ts's "never color alone"
            // rule) — same convention as dock/DockGithubRow.tsx's own CI
            // dot (title="CI: ..."). The title remains as a hover
            // affordance on top of the always-visible text label below (PR3
            // — a hover-only label was easy to miss entirely).
            title={
              held
                ? "Container: recreating…"
                : dockerStatus
                  ? `Container: ${dockerStatus.label}`
                  : undefined
            }
          />
          {held ? (
            <span className="dock-monitor-container-state">recreating…</span>
          ) : (
            dockerStatus && (
              <span className="dock-monitor-container-state">{dockerStatus.label}</span>
            )
          )}
          {orphaned && (
            // Issue #1240 — this row's own control is gone from discovery;
            // its session (and this row) survive only because the stream
            // itself is still live. No dot/kebab/image pill to tint (there's
            // no `control.docker` at all — see this component's own
            // `orphaned` comment above), so the marker is a standalone icon
            // rather than a recolor of something that doesn't exist here.
            <span
              className="dock-monitor-orphaned-icon"
              title="Orphaned — no matching service in current discovery"
            >
              <WarningTriangleIcon size={11} />
            </span>
          )}
          <span className="dock-monitor-name">{control.title}</span>
          {runHostLabel && (
            <span className="dock-monitor-host" title={`Running on ${runHostLabel}`}>
              on {runHostLabel}
            </span>
          )}
          {showSelector && (
            // Hermes review — the one interactive child of this row that
            // didn't already stopPropagation its own clicks (unlike
            // devServerUrl/the kebab/the stream-toggle tag below), so a
            // click on the worktree picker's own trigger used to bubble
            // into onSelect too. `display: contents` keeps this wrapper
            // out of the flex layout entirely — CustomSelect's own root
            // div still has to be the DIRECT flex child of
            // `.dock-monitor-header` for `.dock-monitor-worktree-select`'s
            // own max-width/min-width/flex-shrink (empty-states.css) to
            // size correctly, and a wrapper with any real box would nest it
            // one level too deep — while still sitting in the DOM tree
            // click events bubble through, which is all this needs.
            <span style={{ display: "contents" }} onClick={(e) => e.stopPropagation()}>
              <CustomSelect
                className="dock-monitor-worktree-select"
                value={selectedValue}
                options={worktreeOptions}
                label={worktreeName}
                menuPlacement="top"
                menuAlign="right"
                // Issue #2495 — a project can have dozens of branches, and
                // the branch names are long enough that the menu used to run
                // off the left edge of the screen with no way to find one
                // branch among them. The filter is opt-in on CustomSelect
                // (other pickers keep the plain list), and the empty state
                // names what it is filtering.
                searchable
                emptyMessage="No matching branches"
                onChange={onWorktreeChange}
              />
            </span>
          )}
          {onOpenInBrowser && (
            <button
              type="button"
              className="dock-monitor-open-browser"
              aria-label={`Open ${control.title} in browser`}
              title="Open in browser"
              onClick={(e) => {
                e.stopPropagation();
                onOpenInBrowser();
              }}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <GlobeIcon size={12} />
            </button>
          )}
          {control.docker && (
            <span
              className={`dock-monitor-url dock-monitor-image${updateAvailable ? " dock-monitor-image-update" : ""}`}
              title={
                updateAvailable
                  ? `${control.docker.imageRef} — update available`
                  : control.docker.imageRef
              }
            >
              <ContainerIcon size={11} />
              <span className="dock-monitor-url-text">{imagePillLabel(control.docker)}</span>
            </span>
          )}
          {
            // Hidden entirely rather than rendered with every item disabled
            // (KebabMenu's own per-item `disabled` exists and would work
            // here too) — four dead menu entries behind a still-clickable
            // trigger is worse than no trigger at all for something this
            // short-lived (~1 poll interval).
          }
          {control.docker && !held && (
            <span className="dock-monitor-kebab" onClick={(e) => e.stopPropagation()}>
              <KebabMenu
                title={`${control.title} actions`}
                menuPlacement="top"
                items={[
                  {
                    key: "service-restart",
                    label: "Restart service",
                    icon: <RefreshIcon size={12} />,
                    onClick: onServiceRestart,
                  },
                  {
                    key: "service-stop",
                    label: "Stop service",
                    armLabel: "Click again — stops this service",
                    icon: <KillIcon size={12} />,
                    danger: true,
                    confirm: true,
                    onClick: onServiceStop,
                  },
                  // "only offered when startable" (issue #73 follow-up plan,
                  // narrowed per Hermes review on PR #857) — `paused`/
                  // `restarting` fail `docker compose start` outright, so
                  // this checks the states start actually applies to rather
                  // than just excluding `running`.
                  ...(isStartable(control.docker.state)
                    ? [
                        {
                          key: "service-start",
                          label: "Start service",
                          icon: <PlayTriangleIcon size={12} />,
                          onClick: onServiceStart,
                        },
                      ]
                    : []),
                  // The stack-wide actions (restart/apply/pull-or-rebuild/
                  // stop) used to repeat here, identically, on every
                  // service row of the same stack — hoisted to a single
                  // per-compose-project DockStackHeader kebab instead (see
                  // Dock.tsx's DockColumn). check-update stays per-service:
                  // pullable is per-service, the route short-circuits per
                  // service, and updateAvailable drives THIS row's own
                  // image-pill tint — hoisting it would either lose that
                  // tint or lie about which service was actually checked.
                  {
                    key: "check-update",
                    label: "Check for update",
                    icon: <RefreshIcon size={12} />,
                    disabled: !control.docker.pullable,
                    // Issue #1106 — the disabled state alone gave no reason;
                    // wording matches docs/dock.md's own explanation.
                    title: !control.docker.pullable
                      ? "No registry image to compare — this service is built from source"
                      : undefined,
                    onClick: onCheckUpdate,
                  },
                ]}
              />
            </span>
          )}
          {portConflict && (
            <span className="dock-monitor-tag dock-monitor-check-status error">
              {portConflict.message}
              {portConflict.holderSessionId !== undefined && onOpenHolder && (
                <button
                  type="button"
                  className="dock-monitor-port-action"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenHolder();
                  }}
                >
                  Open holder
                </button>
              )}
              {portConflict.holderSessionId !== undefined && onStopHolderAndStart && (
                <button
                  type="button"
                  className="dock-monitor-port-action"
                  onClick={(e) => {
                    e.stopPropagation();
                    onStopHolderAndStart();
                  }}
                >
                  Stop holder and start
                </button>
              )}
            </span>
          )}
          {installing && (
            <span className="dock-monitor-tag dock-monitor-check-status" role="status">
              {INSTALLING_LABEL}
            </span>
          )}
          {checkStatus && (
            <span
              className={`dock-monitor-tag dock-monitor-check-status${checkStatus.isError ? " error" : ""}`}
              // A server refusal can be a whole sentence; the tag ellipsizes.
              title={checkStatus.message}
            >
              {checkStatus.message}
            </span>
          )}
          {(() => {
            // Text is the same regardless of `held` — a held control's log
            // SESSION is untouched (that's the entire point of the hold;
            // see `held`'s own doc comment above), so `running` reads
            // exactly as it did before the container vanished, and the tag
            // must keep saying so. Only the INTERACTIVITY drops while
            // held, same as the kebab above: a click here would 404
            // against a container the backend's discovery no longer knows
            // about.
            if (held) {
              return <span className="dock-monitor-tag">{streamLabel}</span>;
            }
            return (
              <span
                className={`dock-monitor-tag dock-monitor-stream-toggle${armed ? " armed" : ""}`}
                role="button"
                tabIndex={0}
                // Mirrors the old header's own title logic (armed → confirm
                // wording; running + confirmBeforeKill → explain the arm
                // step; otherwise no tooltip — starting a stream needs no
                // explanation, and an immediate stop with confirmBeforeKill
                // off doesn't either) verbatim, just re-scoped to this tag.
                title={
                  armed
                    ? "Click again to confirm — ends the running program"
                    : running && confirmBeforeKill
                      ? "Click to stop this stream"
                      : undefined
                }
                aria-label={`${control.title}, log streaming ${streamLabel}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleStream();
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  e.stopPropagation();
                  onToggleStream();
                }}
              >
                {streamLabel}
              </span>
            );
          })()}
          {
            // Issue #1239 — pins this row as the dock's SECOND, independently
            // selected log pane. Hidden outright (not just disabled) on the
            // currently `selected` row — pinning "yourself" as your own
            // second pane is meaningless, same "hide entirely rather than a
            // dead affordance" call the docker kebab above makes for `held`.
            // Also hidden while `held`, same reasoning as the kebab: a held
            // control's own identity can't be resolved against live
            // discovery, so a click here has nothing real to act on.
            !selected && !held && (
              <span
                className={`dock-monitor-tag dock-monitor-pin${
                  pinned
                    ? canShowSecondPane
                      ? " dock-monitor-pin--pinned"
                      : " dock-monitor-pin--hidden"
                    : ""
                }`}
                role="button"
                tabIndex={0}
                // The dimmed `--hidden` modifier only ever applies to the
                // ALREADY-pinned row (see the className above) — a plain
                // unpinned row's title stays undefined regardless of
                // `canShowSecondPane`, since clicking it to pin is always
                // valid even when the column is currently too narrow to
                // show the result (Dock.tsx's own `pinnedKey`/
                // `canShowSecondPane` doc comments: the pin is never
                // cleared for width alone).
                title={
                  pinned && !canShowSecondPane
                    ? "Pinned — hidden until this column is wider"
                    : undefined
                }
                aria-label={`${control.title}, ${pinned ? "pinned" : "pin"} second log pane`}
                onClick={(e) => {
                  e.stopPropagation();
                  onTogglePin();
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  e.stopPropagation();
                  onTogglePin();
                }}
              >
                {pinned ? "pinned" : "pin"}
              </span>
            )
          }
        </div>
      </div>
      <DockBranchPreviews items={branchPreviews} onOpenSession={onOpenSession} />
    </Fragment>
  );
}

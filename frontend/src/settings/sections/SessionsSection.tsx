import { Fragment, useState } from "react";
import { useDashboardStore } from "../../store/index.js";
import { resolveAgentLogo } from "../../cliLogos.js";
import { GroupHeading, NumberField, Row, Toggle } from "../../ui/primitives.js";
import { GitIdentityFields } from "../../ui/GitIdentityFields.js";
import { clampSetting, settingRange } from "../../../../src/shared/settings-rules.js";

export function SessionsSection() {
  const {
    settings,
    updateSettings,
    hideEndedSessions,
    setHideEndedSessions,
    showTaskSessions,
    setShowTaskSessions,
  } = useDashboardStore();
  const theme = useDashboardStore((s) => s.theme);
  const s = settings.sessions;
  const agentLogoUrl = resolveAgentLogo("claude", theme);
  const namePreviewParts = s.namePattern.split("{agent}");

  // Hermes review, PR #563 round 4 — every other Settings number field
  // PATCHes on every keystroke (400ms-debounced, see settingsMerge.ts), but
  // both of these two immediately trigger a REAL, destructive sweep on
  // arrival (routes/settings.ts calls app.reconfigureEventRetention()
  // unconditionally whenever either value changes, which runs the sweep
  // now, not just re-arms a future timer). Typing "50" as "5" then "0"
  // would PATCH an intermediate "5" the instant the debounce elapses,
  // permanently deleting all but the newest 5 events of every session
  // before "50" ever lands — before this fix, the smaller field was already
  // that dangerous at cap=1. Same onChange-draft/onCommit-PATCH split
  // TaskMasterSection's budget/throttle fields already use for their own
  // "0 is a real value, don't persist mid-edit" reason (Hermes review, PR
  // #480) — same clampSetting helper too.
  const [eventRetentionDaysDraft, setEventRetentionDaysDraft] = useState<number | null>(null);
  const [eventRetentionPerSessionDraft, setEventRetentionPerSessionDraft] = useState<number | null>(
    null,
  );

  return (
    <>
      <div style={{ padding: "6px 0 12px" }}>
        <div style={{ fontSize: "0.84375rem", fontWeight: 500 }}>New-session name pattern</div>
        <div style={{ fontSize: "0.75rem", color: "var(--muted)", marginTop: 3 }}>
          Tokens:{" "}
          <span style={{ fontFamily: "Geist Mono, monospace", color: "var(--c)" }}>
            {"{agent}"}
          </span>{" "}
          <span style={{ fontFamily: "Geist Mono, monospace", color: "var(--c)" }}>
            {"{project}"}
          </span>{" "}
          <span style={{ fontFamily: "Geist Mono, monospace", color: "var(--c)" }}>{"{n}"}</span>
        </div>
        <div className="settings-numberfield" style={{ marginTop: 11, width: "100%" }}>
          <input
            style={{ flex: 1, textAlign: "left", width: "auto" }}
            value={s.namePattern}
            onChange={(e) => updateSettings({ sessions: { namePattern: e.target.value } })}
          />
          <span
            className="settings-numberfield-suffix"
            style={{ display: "flex", alignItems: "center", gap: 4 }}
          >
            →{" "}
            {namePreviewParts.map((part, i) => (
              <Fragment key={i}>
                {i > 0 && (
                  <>
                    {agentLogoUrl && <img src={agentLogoUrl} alt="" width={14} height={14} />}
                    <span>Claude Code</span>
                  </>
                )}
                <span>{part.replaceAll("{project}", "mullion-hq").replaceAll("{n}", "1")}</span>
              </Fragment>
            ))}
          </span>
        </div>
      </div>

      <Row label="Confirm before kill" desc="Require a second click to kill a session.">
        <Toggle
          on={s.confirmBeforeKill}
          onChange={(v) => updateSettings({ sessions: { confirmBeforeKill: v } })}
        />
      </Row>
      <Row
        label="Agents ask before irreversible actions"
        desc={
          "When an agent uses Mullion's tools to kill a child session, replace or remove dock" +
          " controls, close a task or delete a device, its CLI asks you to confirm first." +
          " Needs a CLI that supports MCP confirmation dialogs (Claude Code, Codex, opencode)." +
          " Task Master, child and skip-permissions sessions never ask." +
          " Applies to sessions started after the change."
        }
      >
        <Toggle
          on={s.confirmDestructiveMcpTools}
          onChange={(v) => updateSettings({ sessions: { confirmDestructiveMcpTools: v } })}
        />
      </Row>
      <Row
        label="Disable Claude in Chrome"
        desc={
          "Start Claude Code with --no-chrome, so agents lose access to your logged-in Chrome" +
          " and use Mullion's browser. Applies to sessions started after the change."
        }
      >
        <Toggle
          on={s.claudeNoChrome}
          onChange={(v) => updateSettings({ sessions: { claudeNoChrome: v } })}
        />
      </Row>
      <Row
        label="Show exited & killed sessions"
        desc="Keep sessions that have ended visible in the sidebar."
      >
        <Toggle on={!hideEndedSessions} onChange={(v) => setHideEndedSessions(!v)} />
      </Row>
      <Row
        label="Show task sessions"
        desc="Show the sessions Task Master started, current and replaced, in the sidebar alongside your own."
      >
        <Toggle on={showTaskSessions} onChange={setShowTaskSessions} />
      </Row>
      <div style={{ paddingTop: 6 }}>
        <GroupHeading title="Child sessions" />
      </div>
      <Row
        label="Auto-open child session panels"
        desc={
          "When an agent starts a child session, open its panel next to the" +
          " parent automatically. Child sessions always appear in the sidebar."
        }
      >
        <Toggle
          on={s.autoOpenChildPanels}
          onChange={(v) => updateSettings({ sessions: { autoOpenChildPanels: v } })}
        />
      </Row>
      <Row
        label="Tell the parent when a child finishes or needs a human"
        desc={
          "When a child session finishes its turn or exits, send its parent a message with the" +
          " child's final answer, or when the child is waiting for an approval or an answer that only" +
          " a human can give, once the parent is idle. A parent that already waited for the" +
          " child, or killed it, is not told."
        }
      >
        <Toggle
          on={s.notifyParentOnChildFinish}
          onChange={(v) => updateSettings({ sessions: { notifyParentOnChildFinish: v } })}
        />
      </Row>
      <Row
        label="Continue a session after a usage limit resets"
        desc={
          "When a non-task session hits a usage limit with a known reset time (up to 7 days away)," +
          " queue a system prompt to continue one minute after the reset. Cancelled if the session" +
          " makes progress, receives your input, or exits. Stops after 3 consecutive continues with" +
          " no completed turn."
        }
      >
        <Toggle
          on={s.autoResumeAfterRateLimit}
          onChange={(v) => updateSettings({ sessions: { autoResumeAfterRateLimit: v } })}
        />
      </Row>
      <div style={{ padding: "6px 0 12px" }}>
        <div style={{ fontSize: "0.84375rem", fontWeight: 500 }}>Git identity for sessions</div>
        <div style={{ fontSize: "0.75rem", color: "var(--muted)", margin: "3px 0 8px" }}>
          Commits made by Mullion sessions use this name and email on every host, instead of
          whatever the host's git has (or lacks). Applied per session only; nothing is written to
          git config. A project can override it. Leave either field blank to use each host's own
          identity.
        </div>
        <GitIdentityFields
          value={s.gitIdentity}
          onChange={(gitIdentity) => updateSettings({ sessions: { gitIdentity } })}
        />
      </div>
      <Row
        label="Max child sessions per parent"
        desc="The most child sessions one agent can have running at the same time."
      >
        <NumberField
          value={s.maxChildSessionsPerParent}
          {...settingRange("sessions.maxChildSessionsPerParent")}
          width={46}
          suffix="children"
          onChange={(v) => updateSettings({ sessions: { maxChildSessionsPerParent: v } })}
        />
      </Row>
      <Row
        label="Fan-out quota warning"
        desc="Tell an agent that spawns a second child when the provider's quota is this much used. Needs Runway. 0 turns it off."
      >
        <NumberField
          value={s.fanOutQuotaWarnPercent}
          {...settingRange("sessions.fanOutQuotaWarnPercent")}
          width={46}
          suffix="%"
          onChange={(v) => updateSettings({ sessions: { fanOutQuotaWarnPercent: v } })}
        />
      </Row>

      <div style={{ paddingTop: 6 }}>
        <GroupHeading title="Cleanup & history" />
      </div>
      <Row
        label="Auto-reconcile interval"
        desc="How often Mullion checks for sessions that have exited."
      >
        <NumberField
          value={s.reconcileIntervalSeconds}
          {...settingRange("sessions.reconcileIntervalSeconds")}
          width={46}
          suffix="seconds"
          onChange={(v) => updateSettings({ sessions: { reconcileIntervalSeconds: v } })}
        />
      </Row>
      <Row
        label="Stale error timeout"
        desc="How long an unresolved error stays on a session before it's cleared."
      >
        <NumberField
          value={s.staleErrorSeconds}
          {...settingRange("sessions.staleErrorSeconds")}
          width={46}
          suffix="seconds"
          onChange={(v) => updateSettings({ sessions: { staleErrorSeconds: v } })}
        />
      </Row>
      <Row
        label="Stale busy timeout"
        desc="How long a busy state (compacting, running subagents, a tool call) stays on a silent session before it's cleared. Keep this longer than the error timeout — this work can legitimately run for a while."
      >
        <NumberField
          value={s.staleBusySeconds}
          {...settingRange("sessions.staleBusySeconds")}
          width={46}
          suffix="seconds"
          onChange={(v) => updateSettings({ sessions: { staleBusySeconds: v } })}
        />
      </Row>
      <Row
        label="Persist session event history"
        desc="Save session events so the timeline survives a restart. Only events from now on are recorded. Limit events are kept either way, so a task can be parked until the provider reset."
      >
        <Toggle
          on={s.eventPersistence}
          onChange={(v) => updateSettings({ sessions: { eventPersistence: v } })}
        />
      </Row>
      <Row
        label="Event history retention"
        desc="Delete saved events older than this. 0 keeps them forever."
      >
        <NumberField
          value={eventRetentionDaysDraft ?? s.eventRetentionDays}
          {...settingRange("sessions.eventRetentionDays")}
          width={46}
          suffix="days"
          onChange={setEventRetentionDaysDraft}
          onCommit={(v) => {
            setEventRetentionDaysDraft(null);
            updateSettings({
              sessions: { eventRetentionDays: clampSetting("sessions.eventRetentionDays", v) },
            });
          }}
        />
      </Row>
      <Row
        label="Event history cap per session"
        desc="Keep only this many of the newest saved events per session. 0 means no limit."
      >
        <NumberField
          value={eventRetentionPerSessionDraft ?? s.eventRetentionPerSession}
          {...settingRange("sessions.eventRetentionPerSession")}
          width={70}
          suffix="events"
          onChange={setEventRetentionPerSessionDraft}
          onCommit={(v) => {
            setEventRetentionPerSessionDraft(null);
            updateSettings({
              sessions: {
                eventRetentionPerSession: clampSetting("sessions.eventRetentionPerSession", v),
              },
            });
          }}
        />
      </Row>
    </>
  );
}

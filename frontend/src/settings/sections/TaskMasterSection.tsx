import { useState } from "react";
import { useDashboardStore, FALLBACK_TASK_MASTER_ENV } from "../../store/index.js";
import { resolveTaskMaster } from "../../taskConfig.js";
import {
  Dropdown,
  Eyebrow,
  NumberField,
  Row,
  SecondaryButton,
  Toggle,
  TextInput,
} from "../../ui/primitives.js";
import {
  hermesReviewerAvailable,
  reviewAgentOptions,
  withCurrentReviewAgent,
} from "../agentOptions.js";
import { TaskMasterProviders } from "./TaskMasterProviders.js";
import { TaskMasterProjects } from "./TaskMasterProjects.js";
import { clampSetting, settingRange } from "../../../../src/shared/settings-rules.js";

// Task Master Settings UI follow-up — the first place settings.taskMaster
// is surfaced at all (it previously only had a backend/API surface). Every
// control here writes and displays the
// *effective* (env-default-or-override) value — the -1/"inherit" sentinels
// settings.ts's taskMaster field uses are never shown to the user, per the
// plan's "sentinels are invisible in the UI" decision; Reset below is the
// only thing that ever writes a sentinel back.
export function TaskMasterSection({ onOpenModels }: { onOpenModels: () => void }) {
  const { settings, updateSettings, taskMasterEnv } = useDashboardStore();
  const tm = settings.taskMaster;
  const env = taskMasterEnv ?? FALLBACK_TASK_MASTER_ENV;
  const resolved = resolveTaskMaster(tm, env);

  // Local drafts for the two 0-is-a-real-value fields (budget, throttle) —
  // see the comment above the "Per-task budget" row. `onChange` only updates
  // this draft (so typing/clearing stays responsive); the settings PATCH
  // fires from `onCommit` (blur/Enter) instead, so a momentarily-cleared
  // field never reaches the debounced patch as a persisted "0".
  const [quotaDraft, setQuotaDraft] = useState<number | null>(null);
  const [parksDraft, setParksDraft] = useState<number | null>(null);
  const [maxConcurrentDraft, setMaxConcurrentDraft] = useState<number | null>(null);
  const [inReviewDraft, setInReviewDraft] = useState<number | null>(null);
  const [startDraft, setStartDraft] = useState<number | null>(null);
  const [budgetDraft, setBudgetDraft] = useState<number | null>(null);
  const [featureBudgetDraft, setFeatureBudgetDraft] = useState<number | null>(null);
  const [throttleDraft, setThrottleDraft] = useState<number | null>(null);
  const [graceDraft, setGraceDraft] = useState<number | null>(null);
  const [maxParkDraft, setMaxParkDraft] = useState<number | null>(null);
  const [ciWaitDraft, setCiWaitDraft] = useState<number | null>(null);
  const [roundsDraft, setRoundsDraft] = useState<number | null>(null);
  const [trustedDraft, setTrustedDraft] = useState<string | null>(null);
  const [overlapIgnoreDraft, setOverlapIgnoreDraft] = useState<string | null>(null);
  const [sweepItemsDraft, setSweepItemsDraft] = useState<number | null>(null);
  const [sweepAgeDraft, setSweepAgeDraft] = useState<number | null>(null);

  return (
    <>
      <Row
        label="Enable Task Master"
        desc={`Picks up labeled GitHub issues, claims ready tasks automatically, and hands finished work to review. When off, the task board still works and tasks already running keep their budget and GitHub status. Server default: ${env.enabled ? "on" : "off"}.`}
      >
        <Toggle
          on={resolved.enabled}
          onChange={(v) => updateSettings({ taskMaster: { enabled: v ? "on" : "off" } })}
        />
      </Row>
      <Row
        label="Pause auto-claim"
        desc={
          "Stop claiming new ready tasks. Tasks already running are unaffected, tasks parked" +
          " on a provider rate limit still resume after their reset, or on another provider" +
          " that can take them (unless their project has auto-claim off), and you can still" +
          " claim a task manually from the Tasks panel." +
          (resolved.enabled ? "" : " Has no effect while Task Master is off.")
        }
      >
        <Toggle
          on={tm.autoClaimPaused}
          disabled={!resolved.enabled}
          onChange={(v) => updateSettings({ taskMaster: { autoClaimPaused: v } })}
        />
      </Row>
      <Row
        label="Avoid file overlap"
        desc={
          "Do not auto-claim a ready task whose issue names a file that a task in progress or in" +
          " review names or has changed. A small change does not hold a task, except in a migration" +
          " or a file the other task's issue names, or a deleted or binary file. A task you claim waits in the queue until the file is free." +
          (resolved.enabled ? "" : " Nothing is held while Task Master is off.")
        }
      >
        <Toggle
          on={tm.avoidFileOverlap !== false}
          disabled={!resolved.enabled}
          onChange={(v) => updateSettings({ taskMaster: { avoidFileOverlap: v } })}
        />
      </Row>
      <Row
        label="Files that may overlap"
        desc="Tasks sharing only these files run at the same time. One path pattern per line: * matches within a folder, ** across folders. Leave empty to count every file."
        align="start"
      >
        <textarea
          className="settings-mcp-textarea"
          style={{ width: 260 }}
          spellCheck={false}
          aria-label="Files that may overlap"
          disabled={!resolved.enabled || tm.avoidFileOverlap === false}
          value={overlapIgnoreDraft ?? tm.fileOverlapIgnore.join("\n")}
          onChange={(e) => setOverlapIgnoreDraft(e.target.value)}
          onBlur={() => {
            if (overlapIgnoreDraft === null) return;
            updateSettings({
              taskMaster: {
                fileOverlapIgnore: overlapIgnoreDraft
                  .split("\n")
                  .map((p) => p.trim())
                  .filter((p) => p !== ""),
              },
            });
            setOverlapIgnoreDraft(null);
          }}
        />
      </Row>
      <Row
        label="Slow claiming: host load"
        desc="Auto-claim takes nothing for a host whose load per core is at or above a limit. For a host with a 1-minute load average, the limit is this value. For a host that reports CPU usage instead (Windows, a Linux container), it is this value or 0.95, whichever is lower, so a value below 0.95 applies unchanged to every host. A host with no recent load report is not limited. Manual claims are never slowed."
      >
        <NumberField
          decimal
          value={tm.pacing.maxLoadPerCore}
          {...settingRange("taskMaster.pacing.maxLoadPerCore")}
          width={54}
          suffix="per core"
          onChange={() => {}}
          onCommit={(v) => {
            updateSettings({
              taskMaster: {
                pacing: { maxLoadPerCore: clampSetting("taskMaster.pacing.maxLoadPerCore", v) },
              },
            });
          }}
        />
      </Row>
      <Row
        label="Slow claiming: provider quota"
        desc="When Runway reports an agent's provider window at or above this, auto-claim takes at most one new task per check for that agent."
      >
        <NumberField
          value={quotaDraft ?? tm.pacing.quotaSlowdownPercent}
          {...settingRange("taskMaster.pacing.quotaSlowdownPercent")}
          width={46}
          suffix="%"
          onChange={setQuotaDraft}
          onCommit={(v) => {
            setQuotaDraft(null);
            updateSettings({
              taskMaster: {
                pacing: {
                  quotaSlowdownPercent: clampSetting("taskMaster.pacing.quotaSlowdownPercent", v),
                },
              },
            });
          }}
        />
      </Row>
      <Row
        label="Slow claiming: rate-limited tasks"
        desc="When this many of an agent's tasks are waiting on a provider rate limit, auto-claim takes nothing more for that agent until one of them resets."
      >
        <NumberField
          value={parksDraft ?? tm.pacing.rateLimitParkThreshold}
          {...settingRange("taskMaster.pacing.rateLimitParkThreshold")}
          width={46}
          suffix="tasks"
          onChange={setParksDraft}
          onCommit={(v) => {
            setParksDraft(null);
            updateSettings({
              taskMaster: {
                pacing: {
                  rateLimitParkThreshold: clampSetting(
                    "taskMaster.pacing.rateLimitParkThreshold",
                    v,
                  ),
                },
              },
            });
          }}
        />
      </Row>
      <Row
        label="Auto-adopt rebased remote head"
        desc={
          "When a task's PR branch was rebased or amended outside the worker, automatically" +
          " reset the clean worktree to the PR head if every local commit has a patch-equivalent" +
          " commit on the remote." +
          (resolved.enabled ? "" : " Inactive while Task Master is off.")
        }
      >
        <Toggle
          on={tm.autoAdoptRebasedRemote === true}
          disabled={!resolved.enabled}
          onChange={(v) => updateSettings({ taskMaster: { autoAdoptRebasedRemote: v } })}
        />
      </Row>
      <Row
        label="Lean launch"
        desc={
          "Claude Code workers and reviewers see only Mullion's MCP server and the extra MCP" +
          " servers configured in Mullion, not your own, claude.ai connectors or plugin servers."
        }
      >
        <Toggle
          on={tm.leanLaunch !== false}
          onChange={(v) => updateSettings({ taskMaster: { leanLaunch: v } })}
        />
      </Row>
      <Row
        label="Max concurrent claims"
        desc={`The most tasks that can run at the same time, across all hosts. Queued tasks wait until a slot frees up. To also limit a single host, set its Max task workers in Settings → Hosts. Server default: ${env.maxConcurrent}.`}
      >
        <NumberField
          value={maxConcurrentDraft ?? resolved.maxConcurrent}
          {...settingRange("taskMaster.maxConcurrent")}
          width={46}
          suffix="tasks"
          onChange={(v) =>
            setMaxConcurrentDraft(Math.min(v, settingRange("taskMaster.maxConcurrent").max))
          }
          onCommit={(v) => {
            setMaxConcurrentDraft(null);
            // Two-sided clamp on commit only (Hermes review, PR #480,
            // second pass) — unlike budget/throttle, a repaired
            // maxConcurrent lands on the -1 "inherit" sentinel server-side
            // (`dangerousBelow` in settings-rules.ts), not a fixed default,
            // so a displayed "0" would be doubly misleading. Clamping the
            // lower bound here is safe: onCommit is a one-shot blur/Enter
            // event, so there's no next keystroke for a snap-to-1 to
            // corrupt the way there would be on every keystroke.
            updateSettings({
              taskMaster: { maxConcurrent: clampSetting("taskMaster.maxConcurrent", v) },
            });
          }}
        />
      </Row>
      <Row
        label="Max tasks in review"
        desc="Queued tasks wait while this many are in review, counting running tasks in their first round. Tasks waiting for your approval don't count. Fix rounds and retries are never held."
      >
        <NumberField
          value={inReviewDraft ?? resolved.maxInReview}
          {...settingRange("taskMaster.maxInReview")}
          width={46}
          suffix={(inReviewDraft ?? resolved.maxInReview) === 0 ? "no limit" : "tasks"}
          onChange={setInReviewDraft}
          onCommit={(v) => {
            setInReviewDraft(null);
            updateSettings({
              taskMaster: { maxInReview: clampSetting("taskMaster.maxInReview", v) },
            });
          }}
        />
      </Row>
      {/*
        Hermes review, PR #480 — clearing this field (or the throttle one
        below) fires onChange(0), and 0 IS this field's real "unlimited"
        value, so persisting every keystroke (like every other Settings
        number field does) risked a debounced PATCH landing mid-edit with
        "no budget enforcement". Fixed by decoupling display from commit:
        onChange only updates local draft state (kept responsive), and the
        settings PATCH fires from onCommit (blur/Enter) instead — an
        in-progress "0" from clearing the field never reaches the store
        unless the user actually stops editing there.
      */}
      <Row
        label="Per-task budget"
        desc={`How long a task may run before it's stopped and marked failed. 0 means no limit. Server default: ${env.budgetMinutes} min.`}
      >
        <NumberField
          value={budgetDraft ?? resolved.budgetMinutes}
          {...settingRange("taskMaster.budgetMinutes")}
          width={54}
          suffix="minutes"
          onChange={setBudgetDraft}
          onCommit={(v) => {
            setBudgetDraft(null);
            updateSettings({
              taskMaster: { budgetMinutes: clampSetting("taskMaster.budgetMinutes", v) },
            });
          }}
        />
      </Row>
      <Row
        label="Feature build budget"
        desc="The time limit of a feature build, in place of the per-task budget. Time spent waiting for you or for a rate limit is not counted. 0 means no limit."
      >
        <NumberField
          value={featureBudgetDraft ?? resolved.featureBudgetHours}
          {...settingRange("taskMaster.featureBudgetHours")}
          width={46}
          suffix={(featureBudgetDraft ?? resolved.featureBudgetHours) === 0 ? "no limit" : "hours"}
          onChange={setFeatureBudgetDraft}
          onCommit={(v) => {
            setFeatureBudgetDraft(null);
            updateSettings({
              taskMaster: { featureBudgetHours: clampSetting("taskMaster.featureBudgetHours", v) },
            });
          }}
        />
      </Row>
      <Row
        label="Worker startup timeout"
        desc="Ask for human attention if a worker has not started a turn. 0 disables this check."
      >
        <NumberField
          value={startDraft ?? resolved.workerStartTimeoutMinutes}
          {...settingRange("taskMaster.workerStartTimeoutMinutes")}
          width={54}
          suffix="minutes"
          onChange={setStartDraft}
          onCommit={(v) => {
            setStartDraft(null);
            updateSettings({
              taskMaster: {
                workerStartTimeoutMinutes: clampSetting("taskMaster.workerStartTimeoutMinutes", v),
              },
            });
          }}
        />
      </Row>
      <Row
        label="Progress-comment throttle"
        desc={`Minimum time between progress comments on the same GitHub issue. 0 posts every update. Server default: ${env.progressCommentMinutes} min.`}
      >
        <NumberField
          value={throttleDraft ?? resolved.progressCommentMinutes}
          {...settingRange("taskMaster.progressCommentMinutes")}
          width={46}
          suffix="minutes"
          onChange={setThrottleDraft}
          onCommit={(v) => {
            setThrottleDraft(null);
            updateSettings({
              taskMaster: {
                progressCommentMinutes: clampSetting("taskMaster.progressCommentMinutes", v),
              },
            });
          }}
        />
      </Row>
      <Row
        label="Rate-limit grace period"
        desc={`When an agent stops because it hit its provider's rate limit, wait this long for it to resume before marking the task failed. 0 fails it immediately. Review agents are also limited by Sessions → Stale error timeout. Server default: ${env.rateLimitGraceMinutes} min.`}
      >
        <NumberField
          value={graceDraft ?? resolved.rateLimitGraceMinutes}
          {...settingRange("taskMaster.rateLimitGraceMinutes")}
          width={46}
          suffix="minutes"
          onChange={setGraceDraft}
          onCommit={(v) => {
            setGraceDraft(null);
            updateSettings({
              taskMaster: {
                rateLimitGraceMinutes: clampSetting("taskMaster.rateLimitGraceMinutes", v),
              },
            });
          }}
        />
      </Row>
      <Row
        label="Longest rate-limit park"
        desc={`When a rate-limited agent's quota resets within this many hours, the task waits and resumes by itself. A later reset, when no other provider can take the task, fails it with the quota and reset time on the card; Retry it once the quota is back. 0 never waits. Server default: ${env.rateLimitMaxParkHours ?? 24} h.`}
      >
        <NumberField
          value={maxParkDraft ?? resolved.rateLimitMaxParkHours}
          {...settingRange("taskMaster.rateLimitMaxParkHours")}
          width={46}
          suffix="hours"
          onChange={setMaxParkDraft}
          onCommit={(v) => {
            setMaxParkDraft(null);
            updateSettings({
              taskMaster: {
                rateLimitMaxParkHours: clampSetting("taskMaster.rateLimitMaxParkHours", v),
              },
            });
          }}
        />
      </Row>
      <Row
        label="Review while CI runs"
        desc="Start the review as soon as the task reaches review, even while CI is still running or has not started. CI still gates the merge. Off: the review waits, up to the CI wait below."
      >
        <Toggle
          on={tm.reviewDuringCi}
          disabled={!resolved.enabled}
          onChange={(v) => updateSettings({ taskMaster: { reviewDuringCi: v } })}
        />
      </Row>
      <Row
        label="Review-agent CI wait"
        desc="How long the review agent waits for CI results on the pull request before it starts, so the review sees real pass/fail results. 0 starts the review immediately. With “Review while CI runs” on, it still bounds the wait when GitHub cannot yet say whether the pull request can merge, or the lookup fails."
      >
        <NumberField
          value={ciWaitDraft ?? resolved.reviewCiWaitMinutes}
          {...settingRange("taskMaster.reviewCiWaitMinutes")}
          width={54}
          suffix="minutes"
          onChange={setCiWaitDraft}
          onCommit={(v) => {
            setCiWaitDraft(null);
            updateSettings({
              taskMaster: {
                reviewCiWaitMinutes: clampSetting("taskMaster.reviewCiWaitMinutes", v),
              },
            });
          }}
        />
      </Row>
      <Row
        label="Auto-approve worker follow-ups"
        desc="Approve an issue a task's worker files, without waiting for you, when the originating task was created or approved by a human, the issue passes the linter and it has no Manual: true line."
      >
        <Toggle
          on={tm.autoApproveFollowUps}
          disabled={!resolved.enabled}
          onChange={(v) => updateSettings({ taskMaster: { autoApproveFollowUps: v } })}
        />
      </Row>
      <Row
        label="Sign task commits"
        desc="Task sessions and the commits Mullion makes for a task sign as the host's git config says. Turn this on only for repositories that require signed commits: the signing key must work without anyone at the machine."
      >
        <Toggle
          on={tm.signCommits}
          disabled={!resolved.enabled}
          onChange={(v) => updateSettings({ taskMaster: { signCommits: v } })}
        />
      </Row>
      <Row
        label="Retry after a review rate limit"
        desc="When the review provider is rate-limited, request the review again once, shortly after the reset time its message names. A limit that is still active is retried at most once per reset window. Off: the task waits for a manual Retry review."
      >
        <Toggle
          on={tm.reviewProviderAutoRetry}
          disabled={!resolved.enabled}
          onChange={(v) => updateSettings({ taskMaster: { reviewProviderAutoRetry: v } })}
        />
      </Row>
      <Row
        label="Automatic fix-up rounds"
        desc="How many times a task may be sent back to its worker automatically — a review that requested changes, a red CI check, or an unresolved PR comment. An approved review's suggestions are collected for a later sweep and never start a round. 0 means unlimited; a project can set its own."
      >
        <NumberField
          value={roundsDraft ?? resolved.maxAutoReturnRounds}
          {...settingRange("taskMaster.maxAutoReturnRounds")}
          width={54}
          suffix={(roundsDraft ?? resolved.maxAutoReturnRounds) === 0 ? "unlimited" : "rounds"}
          onChange={setRoundsDraft}
          onCommit={(v) => {
            setRoundsDraft(null);
            updateSettings({
              taskMaster: {
                maxAutoReturnRounds: clampSetting("taskMaster.maxAutoReturnRounds", v),
              },
            });
          }}
        />
      </Row>
      <Row
        label="Skip permissions on unattended spawns"
        desc={`Start unattended task and review sessions with the agent's skip-permissions mode, so they don't stall at a permission prompt. This lets agents run any tool without asking — enable it only if you trust the tasks. Server default: ${env.skipPermissions ? "on" : "off"}.`}
      >
        <Toggle
          on={resolved.skipPermissions}
          onChange={(v) => updateSettings({ taskMaster: { skipPermissions: v ? "on" : "off" } })}
        />
      </Row>
      <Row
        label="Trusted GitHub logins"
        desc="Task Master only picks up issues (and reads comments) from repo owners, members and collaborators. List extra logins to trust — e.g. a bot account — separated by commas."
        align="start"
      >
        <TextInput
          style={{ width: 260 }}
          autoComplete="off"
          placeholder="octocat, my-bot"
          aria-label="Trusted GitHub logins"
          value={trustedDraft ?? tm.trustedLogins.join(", ")}
          onChange={(e) => setTrustedDraft(e.target.value)}
          onBlur={() => {
            if (trustedDraft === null) return;
            updateSettings({
              taskMaster: {
                trustedLogins: trustedDraft
                  .split(",")
                  .map((l) => l.trim())
                  .filter((l) => l !== ""),
              },
            });
            setTrustedDraft(null);
          }}
        />
      </Row>
      <Row
        label="Nit sweep: batch size"
        desc="Docs and nit suggestions from approved reviews are filed as one low-priority issue per project once this many have piled up."
      >
        <NumberField
          value={sweepItemsDraft ?? tm.nitSweep.minItems}
          {...settingRange("taskMaster.nitSweep.minItems")}
          width={46}
          suffix="nits"
          onChange={setSweepItemsDraft}
          onCommit={(v) => {
            setSweepItemsDraft(null);
            updateSettings({
              taskMaster: {
                nitSweep: { minItems: clampSetting("taskMaster.nitSweep.minItems", v) },
              },
            });
          }}
        />
      </Row>
      <Row
        label="Nit sweep: longest wait"
        desc="File the issue anyway once the oldest collected nit is this old."
      >
        <NumberField
          value={sweepAgeDraft ?? tm.nitSweep.maxAgeDays}
          {...settingRange("taskMaster.nitSweep.maxAgeDays")}
          width={46}
          suffix="days"
          onChange={setSweepAgeDraft}
          onCommit={(v) => {
            setSweepAgeDraft(null);
            updateSettings({
              taskMaster: {
                nitSweep: { maxAgeDays: clampSetting("taskMaster.nitSweep.maxAgeDays", v) },
              },
            });
          }}
        />
      </Row>
      <Row
        label="Nit sweep: approve automatically"
        desc="Approve the sweep issue as soon as it is filed, so a worker can claim it. Off: it waits as a proposal for you to approve."
      >
        <Toggle
          on={tm.nitSweep.autoApprove}
          onChange={(v) => updateSettings({ taskMaster: { nitSweep: { autoApprove: v } } })}
        />
      </Row>
      <TaskMasterProviders />
      <Row
        label="Default review agent"
        desc="Agent that reviews a finished task when neither the task nor its project names one. None leaves the review to a person. Hermes (offered once Task Master reviews are on in Review relay) runs the review on your Hermes server instead of a local CLI."
      >
        <Dropdown
          value={tm.defaultReviewAgent}
          onChange={(v) => updateSettings({ taskMaster: { defaultReviewAgent: v } })}
          options={withCurrentReviewAgent(
            reviewAgentOptions(hermesReviewerAvailable(settings.reviewRelay)),
            tm.defaultReviewAgent,
          )}
        />
      </Row>
      <Row
        label="Models"
        desc="Which model each agent runs, and which tier each step uses, is set on one page."
      >
        <SecondaryButton onClick={onOpenModels}>Settings → Models</SecondaryButton>
      </Row>
      <Row
        label="Reset to server defaults"
        desc="Return Enable, Max concurrent claims, Per-task budget, Progress-comment throttle, Rate-limit grace period, and Skip permissions to the server's defaults. Pause auto-claim, Review while CI runs and Review-agent CI wait are left as they are."
      >
        <SecondaryButton
          onClick={() => {
            setMaxConcurrentDraft(null);
            setBudgetDraft(null);
            setThrottleDraft(null);
            setGraceDraft(null);
            setMaxParkDraft(null);
            updateSettings({
              taskMaster: {
                enabled: "inherit",
                maxConcurrent: -1,
                budgetMinutes: -1,
                progressCommentMinutes: -1,
                rateLimitGraceMinutes: -1,
                rateLimitMaxParkHours: -1,
                skipPermissions: "inherit",
              },
            });
          }}
        >
          Reset
        </SecondaryButton>
      </Row>

      <TaskMasterProjects />

      <Eyebrow
        title="Server settings"
        desc="Set by the server administrator. Changing them requires a restart."
      />
      <div className="settings-info-table">
        <div className="settings-info-row zebra">
          <span className="settings-info-key">GitHub issue label</span>
          <span className="settings-info-value">{env.issueLabel}</span>
        </div>
        <div className="settings-info-row">
          <span className="settings-info-key">Poll interval</span>
          <span className="settings-info-value">{env.pollIntervalSeconds}s</span>
        </div>
      </div>

      <Eyebrow
        title="Agent selection"
        desc="A task's own Agent: or ReviewAgent: line wins, then the project's setting (project menu → Edit), then the defaults above. Agents → Default agent only affects new terminal sessions."
      />
      <Eyebrow
        title="Auto-tag release"
        desc="Whether a merged task opens or updates a release pull request is set per project (project menu → Edit → Auto-tag release). Off by default."
      />
    </>
  );
}

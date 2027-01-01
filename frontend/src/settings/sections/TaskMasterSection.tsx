import { useState } from "react";
import { useDashboardStore } from "../../store/index.js";
import { Dropdown, Row, Toggle, TextInput } from "../../ui/primitives.js";
import {
  hermesReviewerAvailable,
  reviewAgentOptions,
  withCurrentReviewAgent,
} from "../agentOptions.js";
import { TaskMasterProviders } from "./TaskMasterProviders.js";
import { TaskMasterSteps } from "./TaskMasterSteps.js";
import { TaskMasterProjects } from "./TaskMasterProjects.js";
import {
  SettingsForm,
  SettingsGroup,
  SettingsMore,
  SettingsNumber,
} from "../../ui/settingsForm.js";

export function TaskMasterSection({ onOpenAgents }: { onOpenAgents: () => void }) {
  const { settings, updateSettings } = useDashboardStore();
  const tm = settings.taskMaster;
  const enabled = tm.enabled === "on";

  const [trustedDraft, setTrustedDraft] = useState<string | null>(null);
  const [overlapIgnoreDraft, setOverlapIgnoreDraft] = useState<string | null>(null);

  return (
    <SettingsForm>
      <SettingsGroup title="Claiming">
        <Row
          label="Enable Task Master"
          desc="Picks up labeled GitHub issues, claims ready tasks automatically, and hands finished work to review. When off, the task board still works and tasks already running keep their budget and GitHub status."
        >
          <Toggle
            on={enabled}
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
            (enabled ? "" : " Has no effect while Task Master is off.")
          }
        >
          <Toggle
            on={tm.autoClaimPaused}
            disabled={!enabled}
            onChange={(v) => updateSettings({ taskMaster: { autoClaimPaused: v } })}
          />
        </Row>
        <Row
          label="Max concurrent claims"
          desc="The most tasks that can run at the same time, across all hosts. Queued tasks wait until a slot frees up. To also limit a single host, set its Max task workers in Settings → Hosts."
        >
          <SettingsNumber
            setting="taskMaster.maxConcurrent"
            value={tm.maxConcurrent}
            width={46}
            suffix="tasks"
            onCommit={(v) => updateSettings({ taskMaster: { maxConcurrent: v } })}
          />
        </Row>
        <Row
          label="Max tasks in review"
          desc="Queued tasks wait while this many are in review, counting running tasks in their first round. Tasks waiting for your approval don't count. Fix rounds and retries are never held."
        >
          <SettingsNumber
            setting="taskMaster.maxInReview"
            value={tm.maxInReview}
            width={46}
            suffix={(v) => (v === 0 ? "no limit" : "tasks")}
            onCommit={(v) => updateSettings({ taskMaster: { maxInReview: v } })}
          />
        </Row>
        <Row
          label="Per-task budget"
          desc="How long a task may run before it's stopped and marked failed. 0 means no limit."
        >
          <SettingsNumber
            setting="taskMaster.budgetMinutes"
            value={tm.budgetMinutes}
            width={54}
            suffix="minutes"
            onCommit={(v) => updateSettings({ taskMaster: { budgetMinutes: v } })}
          />
        </Row>
        <Row
          label="Feature build budget"
          desc="The time limit of a feature build, in place of the per-task budget. Time spent waiting for you or for a rate limit is not counted. 0 means no limit."
        >
          <SettingsNumber
            setting="taskMaster.featureBudgetHours"
            value={tm.featureBudgetHours}
            width={46}
            suffix={(v) => (v === 0 ? "no limit" : "hours")}
            onCommit={(v) => updateSettings({ taskMaster: { featureBudgetHours: v } })}
          />
        </Row>
      </SettingsGroup>
      <SettingsGroup title="Defaults for every project">
        <TaskMasterProviders />
        <Row
          label="Default review agent"
          desc="Agent that reviews a finished task when neither the task nor its project names one. None leaves the review to a person. Hermes (offered once Task Master reviews are on in GitHub & reviews) runs the review on your Hermes server instead of a local CLI."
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
          label="Automatic fix-up rounds"
          desc="How many times a task may be sent back to its worker automatically — a review that requested changes, a red CI check, or an unresolved PR comment. An approved review's suggestions are collected for a later sweep and never start a round. 0 means unlimited; a project can set its own."
        >
          <SettingsNumber
            setting="taskMaster.maxAutoReturnRounds"
            value={tm.maxAutoReturnRounds}
            width={54}
            suffix={(v) => (v === 0 ? "unlimited" : "rounds")}
            onCommit={(v) => updateSettings({ taskMaster: { maxAutoReturnRounds: v } })}
          />
        </Row>
        <Row
          label="Skip permissions on unattended spawns"
          desc="Start unattended task and review sessions with the agent's skip-permissions mode, so they don't stall at a permission prompt. This lets agents run any tool without asking — enable it only if you trust the tasks."
        >
          <Toggle
            on={tm.skipPermissions === "on"}
            onChange={(v) => updateSettings({ taskMaster: { skipPermissions: v ? "on" : "off" } })}
          />
        </Row>
      </SettingsGroup>
      <SettingsGroup title="Models">
        <SettingsMore label="Model tier per step" desc="Work, review, fix-up">
          <TaskMasterSteps onOpenAgents={onOpenAgents} />
        </SettingsMore>
      </SettingsGroup>
      <TaskMasterProjects />
      <SettingsGroup title="Advanced">
        <SettingsMore label="Slowing down, file overlap, reviews, nit sweep, trusted logins">
          <Row
            label="Avoid file overlap"
            desc={
              "Do not auto-claim a ready task whose issue names a file that a task in progress or in" +
              " review names or has changed. A small change does not hold a task, except in a migration" +
              " or a file the other task's issue names, or a deleted or binary file. A task you claim waits in the queue until the file is free." +
              (enabled ? "" : " Nothing is held while Task Master is off.")
            }
          >
            <Toggle
              on={tm.avoidFileOverlap !== false}
              disabled={!enabled}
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
              disabled={!enabled || tm.avoidFileOverlap === false}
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
            <SettingsNumber
              setting="taskMaster.pacing.maxLoadPerCore"
              value={tm.pacing.maxLoadPerCore}
              decimal
              width={54}
              suffix="per core"
              onCommit={(v) => updateSettings({ taskMaster: { pacing: { maxLoadPerCore: v } } })}
            />
          </Row>
          <Row
            label="Slow claiming: provider quota"
            desc="When Runway reports an agent's provider window at or above this, auto-claim takes at most one new task per check for that agent."
          >
            <SettingsNumber
              setting="taskMaster.pacing.quotaSlowdownPercent"
              value={tm.pacing.quotaSlowdownPercent}
              width={46}
              suffix="%"
              onCommit={(v) =>
                updateSettings({ taskMaster: { pacing: { quotaSlowdownPercent: v } } })
              }
            />
          </Row>
          <Row
            label="Slow claiming: rate-limited tasks"
            desc="When this many of an agent's tasks are waiting on a provider rate limit, auto-claim takes nothing more for that agent until one of them resets."
          >
            <SettingsNumber
              setting="taskMaster.pacing.rateLimitParkThreshold"
              value={tm.pacing.rateLimitParkThreshold}
              width={46}
              suffix="tasks"
              onCommit={(v) =>
                updateSettings({ taskMaster: { pacing: { rateLimitParkThreshold: v } } })
              }
            />
          </Row>
          <Row
            label="Auto-adopt rebased remote head"
            desc={
              "When a task's PR branch was rebased or amended outside the worker, automatically" +
              " reset the clean worktree to the PR head if every local commit has a patch-equivalent" +
              " commit on the remote." +
              (enabled ? "" : " Inactive while Task Master is off.")
            }
          >
            <Toggle
              on={tm.autoAdoptRebasedRemote === true}
              disabled={!enabled}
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
            label="Worker startup timeout"
            desc="Ask for human attention if a worker has not started a turn. 0 disables this check."
          >
            <SettingsNumber
              setting="taskMaster.workerStartTimeoutMinutes"
              value={tm.workerStartTimeoutMinutes}
              width={54}
              suffix="minutes"
              onCommit={(v) => updateSettings({ taskMaster: { workerStartTimeoutMinutes: v } })}
            />
          </Row>
          <Row
            label="Progress-comment throttle"
            desc="Minimum time between progress comments on the same GitHub issue. 0 posts every update."
          >
            <SettingsNumber
              setting="taskMaster.progressCommentMinutes"
              value={tm.progressCommentMinutes}
              width={46}
              suffix="minutes"
              onCommit={(v) => updateSettings({ taskMaster: { progressCommentMinutes: v } })}
            />
          </Row>
          <Row
            label="Rate-limit grace period"
            desc="When an agent stops because it hit its provider's rate limit, wait this long for it to resume before marking the task failed. 0 fails it immediately. Review agents are also limited to 30 minutes."
          >
            <SettingsNumber
              setting="taskMaster.rateLimitGraceMinutes"
              value={tm.rateLimitGraceMinutes}
              width={46}
              suffix="minutes"
              onCommit={(v) => updateSettings({ taskMaster: { rateLimitGraceMinutes: v } })}
            />
          </Row>
          <Row
            label="Longest rate-limit park"
            desc="When a rate-limited agent's quota resets within this many hours, the task waits and resumes by itself. A later reset, when no other provider can take the task, fails it with the quota and reset time on the card; Retry it once the quota is back. 0 never waits."
          >
            <SettingsNumber
              setting="taskMaster.rateLimitMaxParkHours"
              value={tm.rateLimitMaxParkHours}
              width={46}
              suffix="hours"
              onCommit={(v) => updateSettings({ taskMaster: { rateLimitMaxParkHours: v } })}
            />
          </Row>
          <Row
            label="Review while CI runs"
            desc="Start the review as soon as the task reaches review, even while CI is still running or has not started. CI still gates the merge. Off: the review waits, up to the CI wait below."
          >
            <Toggle
              on={tm.reviewDuringCi}
              disabled={!enabled}
              onChange={(v) => updateSettings({ taskMaster: { reviewDuringCi: v } })}
            />
          </Row>
          <Row
            label="Review-agent CI wait"
            desc="How long the review agent waits for CI results on the pull request before it starts, so the review sees real pass/fail results. 0 starts the review immediately. With “Review while CI runs” on, it still bounds the wait when GitHub cannot yet say whether the pull request can merge, or the lookup fails."
          >
            <SettingsNumber
              setting="taskMaster.reviewCiWaitMinutes"
              value={tm.reviewCiWaitMinutes}
              width={54}
              suffix="minutes"
              onCommit={(v) => updateSettings({ taskMaster: { reviewCiWaitMinutes: v } })}
            />
          </Row>
          <Row
            label="Auto-approve worker follow-ups"
            desc="Approve an issue a task's worker files, without waiting for you, when the originating task was created or approved by a human, the issue passes the linter and it has no Manual: true line."
          >
            <Toggle
              on={tm.autoApproveFollowUps}
              disabled={!enabled}
              onChange={(v) => updateSettings({ taskMaster: { autoApproveFollowUps: v } })}
            />
          </Row>
          <Row
            label="Sign task commits"
            desc="Task sessions and the commits Mullion makes for a task sign as the host's git config says. Turn this on only for repositories that require signed commits: the signing key must work without anyone at the machine."
          >
            <Toggle
              on={tm.signCommits}
              disabled={!enabled}
              onChange={(v) => updateSettings({ taskMaster: { signCommits: v } })}
            />
          </Row>
          <Row
            label="Retry after a review rate limit"
            desc="When the review provider is rate-limited, request the review again once, shortly after the reset time its message names. A limit that is still active is retried at most once per reset window. Off: the task waits for a manual Retry review."
          >
            <Toggle
              on={tm.reviewProviderAutoRetry}
              disabled={!enabled}
              onChange={(v) => updateSettings({ taskMaster: { reviewProviderAutoRetry: v } })}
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
            <SettingsNumber
              setting="taskMaster.nitSweep.minItems"
              value={tm.nitSweep.minItems}
              width={46}
              suffix="nits"
              onCommit={(v) => updateSettings({ taskMaster: { nitSweep: { minItems: v } } })}
            />
          </Row>
          <Row
            label="Nit sweep: longest wait"
            desc="File the issue anyway once the oldest collected nit is this old."
          >
            <SettingsNumber
              setting="taskMaster.nitSweep.maxAgeDays"
              value={tm.nitSweep.maxAgeDays}
              width={46}
              suffix="days"
              onCommit={(v) => updateSettings({ taskMaster: { nitSweep: { maxAgeDays: v } } })}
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
        </SettingsMore>
      </SettingsGroup>

      <SettingsGroup
        title="Agent selection"
        desc="A task's own Agent: or ReviewAgent: line wins, then the project's setting (project menu → Edit), then the defaults above. Agents → Default agent only affects new terminal sessions."
      />
      <SettingsGroup
        title="Auto-tag release"
        desc="Whether a merged task opens or updates a release pull request is set per project (project menu → Edit → Auto-tag release). Off by default."
      />
    </SettingsForm>
  );
}

import { Fragment, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useDashboardStore } from "../../store/index.js";
import { api, normalizeAgentId } from "../../api/index.js";
import type { AppSettings } from "../../api/index.js";
import { ModelPicker } from "../ModelPicker.js";
import type { ModelOption } from "../ModelPicker.js";
import { SettingsForm, SettingsGroup } from "../SettingsForm.js";
import { Segmented } from "../../ui/primitives.js";
import {
  CLAUDE_DELEGATE_MODELS,
  CLAUDE_MODELS,
  CLAUDE_SMALL_MODELS,
  CODEX_FALLBACK_MODELS,
  useCatalog,
  toModelOptions,
} from "../../models/modelCatalogs.js";
import { isClaudeModelAlias } from "../../cliModel.js";
import {
  buildCliModelPairs,
  resolveInstalledRoleModels,
  type InstalledRoleModels,
} from "../../modelRoles.js";
import { AGENT_CLIS, modelSettingsKey } from "../../../../src/shared/agent-clis.js";
import {
  ROUND_MODEL_REASONS,
  sanitizeRoundModels,
  type RoundModelReason,
} from "../../../../src/shared/round-models.js";

// One CLI at a time. Names come from AGENT_CLIS, as on the Agents page
// (Antigravity, not "agy").
type Cli = (typeof AGENT_CLIS)[number];

const ROLE_COPY = {
  implementer: { label: "Implementer", desc: "New sessions and workers." },
  reviewer: { label: "Reviewer", desc: "Review sessions." },
  small: { label: "Small", desc: "Background work." },
  delegate: { label: "Delegate", desc: "Cheaper model Task Master workers hand parts to." },
} as const;

const ROUND_LABELS: Record<RoundModelReason, string> = {
  feature: "Feature build",
  ci: "CI fix round",
  conflict: "Merge conflict round",
  rebase: "Rebase round",
  "pr-comment": "PR comment round",
};

type ModelRole = keyof typeof ROLE_COPY;
const ROLES = ["implementer", "reviewer", "small", "delegate"] as const;

const SETTING_FIELD = {
  implementer: "defaultModel",
  reviewer: "reviewerModel",
  small: "smallModel",
  delegate: "delegateModel",
} as const;
const OPENCODE_FIELD = {
  ...SETTING_FIELD,
  implementer: "implementerModel",
  small: "defaultSmallModel",
} as const;

const settingsKey = (cli: Cli) => (cli.id === "opencode" ? cli.id : modelSettingsKey(cli.id));

const storedModels = (settings: AppSettings, cli: Cli): Record<string, string | null | undefined> =>
  settings[settingsKey(cli)];

function defaultLabel(cli: Cli, role: ModelRole): string {
  if (role === "delegate") return "No delegation";
  if (role === "reviewer" && cli.id !== "opencode") return "Same as implementer";
  return `${cli.id === "mcode" ? "mcode" : cli.label} default`;
}

/**
 * Which model CLIs are actually on this host.
 *
 * This is NOT `resolveInstalledRoleModels`. That function answers which
 * model the worker and the reviewer resolve to at the install-wide tier
 * ("installed" there means install-wide, not "the binary exists"). The
 * on-disk signal is the same `available` flag Settings → Agents already
 * renders, from GET /api/agents.
 *
 * Null while loading or after a failed probe: neither means "not installed".
 */
function useDetectedAgents(): ReadonlySet<string> | null {
  const [detected, setDetected] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .listAgents()
      .then((agents) => {
        if (cancelled) return;
        const available = agents.filter((agent) => agent.kind === "agent" && agent.available);
        setDetected(new Set(available.map((agent) => normalizeAgentId(agent.id))));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return detected;
}

/**
 * The advisory note when the reviewer and the worker run on the SAME model —
 * so the reviewer offers no second opinion.
 *
 * The comparison is between the models the two roles ACTUALLY run, which
 * come from two independent agent settings: the worker agent (an issue's
 * `Agent:` line, the project's default agent, or
 * `settings.taskMaster.defaultAgent`) and the review agent (an issue's
 * `ReviewAgent:` line, the project's default review agent, or
 * `settings.taskMaster.defaultReviewAgent`). They may be different CLIs,
 * and then each side's model comes from that CLI's own settings — so
 * comparing one CLI's two roles against each other would compare two
 * models that never met, and a reviewer on a different CLI is the
 * cheapest way to get a genuinely different model.
 *
 * Only fires when both models are explicitly configured. With nothing
 * configured there is no deliberate choice being silently inherited, and
 * warning about it on a fresh install would be noise about nothing.
 *
 * The wording names the per-task directives that outrank this tier, and
 * says that `Model:` applies to BOTH roles: the panel cannot see task
 * bodies, so a task's `Model:` line can create a collapse the panel
 * never sees (and can make the model named here the wrong one). The note
 * points at the levers rather than claiming nothing can change it.
 */
function reviewerModelWarning(roles: InstalledRoleModels): ReactNode {
  if (!roles.shared) return null;
  return (
    <p>
      Install-wide, your reviewer runs on the same model as your worker ({roles.reviewer}, set under{" "}
      {AGENT_CLIS.find(({ bin }) => bin === roles.reviewCli)?.label}) — no second opinion. A task's
      own <code>Model:</code> / <code>Reviewer-Model:</code> line overrides this — and{" "}
      <code>Model:</code> applies to both roles, so it can also make them the same.
    </p>
  );
}

/**
 * The Small model picker used to offer aliases (`haiku`…), and an install may
 * still have one stored. The server ignores it (an alias there would break
 * every haiku-backed Claude Code feature, issue #2032), so say so instead of
 * leaving a setting that silently does nothing.
 */
function smallModelAliasWarning(value: string | null): ReactNode {
  if (value === null || !isClaudeModelAlias(value)) return null;
  return (
    <p>
      Claude Code's Small model <code>{value}</code> is a model alias, not a full model id, so
      Mullion ignores it and Claude Code uses its own default. Pick a full id (or Claude Code
      default) to clear this.
    </p>
  );
}

export function ModelsSection() {
  const { settings, updateSettings } = useDashboardStore();
  const catalogs = {
    opencode: useCatalog(api.listOpenCodeModels),
    agy: useCatalog(api.listAgyModels),
    codex: useCatalog(api.listCodexModels),
    mcode: useCatalog(api.listMcodeModels),
    grok: useCatalog(api.listGrokModels),
  };
  const detected = useDetectedAgents();
  const [picked, setPicked] = useState<string | null>(null);
  // Opens on the CLI Task Master's workers run on.
  const shown = picked ?? settings.taskMaster.defaultAgent;
  const cli = AGENT_CLIS.find(({ bin }) => bin === shown) ?? AGENT_CLIS[0];

  const optionsFor = (role: ModelRole): ModelOption[] => {
    if (cli.id === "claude-code") {
      if (role === "small") return CLAUDE_SMALL_MODELS;
      return role === "delegate" ? CLAUDE_DELEGATE_MODELS : CLAUDE_MODELS;
    }
    const { models } = catalogs[cli.id];
    if (cli.id === "codex" && models.length === 0) return CODEX_FALLBACK_MODELS;
    return toModelOptions(cli.id, models);
  };

  // Each CLI's own two roles, keyed by the binary name the agent settings store.
  const cliPairs = buildCliModelPairs(settings);

  // The models the two roles ACTUALLY run — the worker agent and the
  // review agent are chosen independently, so they can be different CLIs,
  // and each side's model then comes from that CLI's own settings.
  const installedRoles = resolveInstalledRoleModels({
    workerCli: settings.taskMaster?.defaultAgent,
    // "hermes" is an HTTP reviewer, not a model CLI: it has no per-CLI model
    // here (its model is Review relay → Review policy → Model), so it must not
    // be matched against any CLI here.
    reviewCli:
      settings.taskMaster?.defaultReviewAgent === "hermes"
        ? null
        : settings.taskMaster?.defaultReviewAgent,
    pairs: cliPairs,
  });

  const catalogNote = (): string | null => {
    // Claude Code's list is static, and an empty Codex one has a fallback.
    if (cli.id === "claude-code" || cli.id === "codex") return null;
    const { status, models } = catalogs[cli.id];
    if (cli.id === "opencode") {
      // An error is a genuine HTTP/network failure, NOT "opencode isn't
      // installed": the backend swallows exec failures (ENOENT included) and
      // returns [], so that case is the empty one below.
      if (status === "error") return "Couldn't load the model list. Try reopening Settings.";
      if (status === "ready" && models.length === 0) {
        return "No models found. Check that opencode is installed and has a provider configured.";
      }
      return "Pick from opencode's list — no custom id. A task can also set SmallModel:.";
    }
    if (status === "error") {
      const name = cli.id === "agy" ? "agy" : cli.label;
      return `Couldn't load the ${name} model list. Try reopening Settings, or use Custom….`;
    }
    if (status === "ready" && models.length === 0) {
      return `No models found. Check that ${cli.bin} is installed and signed in, or use Custom….`;
    }
    return null;
  };

  const fields: Record<ModelRole, string> = cli.id === "opencode" ? OPENCODE_FIELD : SETTING_FIELD;
  const allowCustom = cli.id !== "opencode";
  const roles = ROLES.filter(
    (role) => role !== "small" || cli.id === "claude-code" || cli.id === "opencode",
  );
  const { roundModels } = settings.taskMaster;
  const missing = detected !== null && !detected.has(cli.bin);

  return (
    <SettingsForm>
      <p className="settings-models-intro">
        Defaults for new sessions and Task Master workers. A task's <code>Model:</code> (both roles)
        or <code>Reviewer-Model:</code> line wins, and so does a launcher that passes{" "}
        <code>--model</code>. Hermes reviews use Review relay → Review policy → Model.
      </p>
      <Segmented
        ariaLabel="Agent CLI"
        value={cli.bin}
        onChange={setPicked}
        options={AGENT_CLIS.map(({ bin, label }) => ({ value: bin, label }))}
      />
      {/* Shown whichever CLI is open. Below the tabs, or its arrival would move
          them under a click; always mounted, so its arrival is announced. */}
      <div role="status" className="settings-models-status">
        {reviewerModelWarning(installedRoles)}
        {smallModelAliasWarning(settings.claudeCode.smallModel)}
      </div>
      {/* Keyed by CLI: an open Custom… field must not carry over to the next one. */}
      <Fragment key={cli.bin}>
        <SettingsGroup
          title={cli.label}
          desc={[missing && "Not detected on this host.", catalogNote()].filter(Boolean).join(" ")}
        >
          {roles.map((role) => (
            <ModelPicker
              key={role}
              label={ROLE_COPY[role].label}
              desc={ROLE_COPY[role].desc}
              ariaLabel={`${cli.label} ${role} model`}
              value={storedModels(settings, cli)[fields[role]] ?? null}
              options={optionsFor(role)}
              defaultLabel={defaultLabel(cli, role)}
              // The Task tool takes only the aliases listed for it.
              allowCustom={allowCustom && !(cli.id === "claude-code" && role === "delegate")}
              onChange={(value) =>
                updateSettings({ [settingsKey(cli)]: { [fields[role]]: value } })
              }
            />
          ))}
        </SettingsGroup>
        <SettingsGroup title="Task Master rounds" desc="Only for Task Master workers.">
          {ROUND_MODEL_REASONS.map((reason) => (
            <ModelPicker
              key={reason}
              label={ROUND_LABELS[reason]}
              ariaLabel={`${cli.label} ${ROUND_LABELS[reason]} model`}
              value={roundModels[reason]?.[cli.bin] ?? null}
              options={optionsFor("implementer")}
              defaultLabel="Same as implementer"
              allowCustom={allowCustom}
              onChange={(model) =>
                updateSettings({
                  taskMaster: {
                    // The whole map is sent; a blank value is how an entry is removed.
                    roundModels: sanitizeRoundModels({
                      ...roundModels,
                      [reason]: { ...roundModels[reason], [cli.bin]: model ?? "" },
                    }),
                  },
                })
              }
            />
          ))}
        </SettingsGroup>
      </Fragment>
    </SettingsForm>
  );
}

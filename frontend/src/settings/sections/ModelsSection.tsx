import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useDashboardStore } from "../../store/index.js";
import { api, normalizeAgentId } from "../../api/index.js";
import type { AppSettings } from "../../api/index.js";
import { ModelSelect } from "../ModelPicker.js";
import type { ModelOption } from "../ModelPicker.js";
import {
  CLAUDE_DELEGATE_MODELS,
  CLAUDE_MODELS,
  CLAUDE_SMALL_MODELS,
  CODEX_FALLBACK_MODELS,
  useCatalog,
} from "../../models/modelCatalogs.js";
import { isClaudeModelAlias } from "../../cliModel.js";
import {
  buildCliModelPairs,
  resolveInstalledRoleModels,
  type InstalledRoleModels,
} from "../../modelRoles.js";
import { RoundModelFields } from "./RoundModelFields.js";
import { AGENT_CLIS, modelSettingsKey } from "../../../../src/shared/agent-clis.js";
import { countRoundModels } from "../../../../src/shared/round-models.js";

// Issue #2073 — one row per CLI, columns for the roles (a fourth, Delegate, tells a
// Task Master worker which cheaper model to hand sizeable parts to). Rows and
// names come from AGENT_CLIS, as on the Agents page (Antigravity, not "agy").
type Cli = (typeof AGENT_CLIS)[number];

// Column header copy. The phone card hides that header, but it does not
// repeat these sentences: the legend already covers new sessions, and an
// empty Small cell is simply absent. The card only keeps the bit the empty
// control does not say itself.
const ROLE_COPY = {
  implementer: { label: "Implementer", desc: "New sessions and workers." },
  reviewer: {
    label: "Reviewer",
    desc: "Review sessions. Empty follows the implementer, except opencode.",
  },
  small: { label: "Small", desc: "Background work. Only Claude Code and opencode." },
  delegate: {
    label: "Delegate",
    desc: "Cheaper model Task Master workers hand parts to. Empty: none.",
  },
} as const;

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

function cardDesc(cli: Cli, role: ModelRole): string | null {
  if (role === "reviewer") {
    // opencode's empty reviewer is its own default, not the implementer, so
    // the shared "except opencode" clause would be talking about this row.
    return cli.id === "opencode"
      ? "Empty stays on opencode's own default."
      : "Empty follows the implementer.";
  }
  if (role === "small") return "Background work.";
  if (role === "delegate") return "Task Master workers hand parts to it. Empty: no delegation.";
  return null;
}

function defaultLabel(cli: Cli, role: ModelRole): string {
  if (role === "delegate") return "No delegation";
  if (role === "reviewer" && cli.id !== "opencode") return "Same as implementer";
  return `${cli.id === "mcode" ? "mcode" : cli.label} default`;
}

type AgentProbe =
  { status: "loading" } | { status: "error" } | { status: "ready"; available: ReadonlySet<string> };

/**
 * Which model CLIs are actually on this host.
 *
 * This is NOT `resolveInstalledRoleModels`. That function answers which
 * model the worker and the reviewer resolve to at the install-wide tier
 * ("installed" there means install-wide, not "the binary exists"). The
 * on-disk signal is the same `available` flag Settings → Agents already
 * renders, from GET /api/agents.
 *
 * `loading` and `error` are not "nothing is installed" — collapsing on
 * either would flash every row shut, and a failed probe would hide CLIs
 * the user can still configure.
 */
function useDetectedAgents(): AgentProbe {
  const [probe, setProbe] = useState<AgentProbe>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    api
      .listAgents()
      .then((agents) => {
        if (cancelled) return;
        const available = new Set<string>();
        for (const agent of agents) {
          if (agent.kind === "agent" && agent.available) available.add(normalizeAgentId(agent.id));
        }
        setProbe({ status: "ready", available });
      })
      .catch(() => {
        if (!cancelled) setProbe({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return probe;
}

function hasStoredModel(settings: AppSettings, cli: Cli): boolean {
  return (
    countRoundModels(settings.taskMaster.roundModels, cli.bin) > 0 ||
    Object.values(storedModels(settings, cli)).some(Boolean)
  );
}

/** In the main list, not behind "Show N more". */
function isPrimary(settings: AppSettings, cli: Cli, probe: AgentProbe): boolean {
  if (probe.status !== "ready") return true;
  if (probe.available.has(cli.bin)) return true;
  const { defaultAgent, defaultReviewAgent } = settings.taskMaster;
  return (
    defaultAgent === cli.bin || defaultReviewAgent === cli.bin || hasStoredModel(settings, cli)
  );
}

function moreLabel(count: number, open: boolean): string {
  const noun = count === 1 ? "CLI" : "CLIs";
  return open ? `Hide ${count} ${noun}` : `Show ${count} more ${noun}`;
}

/**
 * The advisory note under a reviewer-model picker when the reviewer and the
 * worker run on the SAME model — so the reviewer offers no second opinion.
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
 * It is therefore shown only under the REVIEW agent's CLI — under any
 * other CLI the reviewer-model setting is inert, because that CLI is not
 * the one the reviewer runs on.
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
function reviewerModelWarning(cliKey: string, roles: InstalledRoleModels): ReactNode {
  if (!roles.shared) return null;
  if (roles.reviewCli !== cliKey) return null;
  return (
    <p className="settings-models-warning">
      Install-wide, your reviewer runs on the same model as your worker ({roles.reviewer}) — no
      second opinion. A task's own <code>Model:</code> / <code>Reviewer-Model:</code> line overrides
      this — and <code>Model:</code> applies to both roles, so it can also make them the same.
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
    <p className="settings-models-warning">
      <code>{value}</code> is a model alias, not a full model id, so Mullion ignores it and Claude
      Code uses its own default. Pick a full id (or Claude Code default) to clear this.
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
  const probe = useDetectedAgents();
  const [showRest, setShowRest] = useState(false);

  const optionsFor = (cli: Cli, role: ModelRole): ModelOption[] => {
    if (cli.id === "claude-code") {
      if (role === "small") return CLAUDE_SMALL_MODELS;
      return role === "delegate" ? CLAUDE_DELEGATE_MODELS : CLAUDE_MODELS;
    }
    const { models } = catalogs[cli.id];
    if (cli.id === "codex" && models.length === 0) return CODEX_FALLBACK_MODELS;
    return models.map((value) => ({ value }));
  };

  // Each CLI's own two roles, keyed by the agent-option value the
  // install-wide agent settings use ("claude", "codex", "agy", "opencode").
  const cliPairs = buildCliModelPairs(settings);

  // The models the two roles ACTUALLY run — the worker agent and the
  // review agent are chosen independently, so they can be different CLIs,
  // and each side's model then comes from that CLI's own settings.
  const installedRoles = resolveInstalledRoleModels({
    workerCli: settings.taskMaster?.defaultAgent,
    // "hermes" is an HTTP reviewer, not a model CLI: it has no per-CLI model
    // here (its model is Review relay → Review policy → Model), so it must not
    // be matched against any CLI card.
    reviewCli:
      settings.taskMaster?.defaultReviewAgent === "hermes"
        ? null
        : settings.taskMaster?.defaultReviewAgent,
    pairs: cliPairs,
  });

  const primaryCount = AGENT_CLIS.filter((cli) => isPrimary(settings, cli, probe)).length;
  const showAll = primaryCount === 0 || primaryCount === AGENT_CLIS.length;
  const hiddenCount = showAll ? 0 : AGENT_CLIS.length - primaryCount;

  const catalogNote = (cli: Cli): string | null => {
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

  return (
    <div className="settings-models">
      <p className="settings-models-legend">
        Install-wide defaults for new sessions and Task Master workers. A task's <code>Model:</code>{" "}
        or <code>Reviewer-Model:</code> line overrides them, and <code>Model:</code> applies to both
        roles. A launcher that already passes <code>--model</code> (or <code>-m</code>, where the
        CLI has it) is left alone. These are model settings for local CLIs; when the review agent is
        Hermes, its model is set under Review relay → Review policy → Model instead. Task Master
        rounds apply only to Task Master workers, and a task's own model or <code>Model:</code> line
        wins over them.
      </p>
      <div className="settings-models-grid">
        <div className="settings-models-head">
          <span />
          {ROLES.map((role) => (
            <span key={role}>
              <span className="settings-models-col">{ROLE_COPY[role].label}</span>
              <span className="settings-models-col-desc">{ROLE_COPY[role].desc}</span>
            </span>
          ))}
        </div>
        {AGENT_CLIS.filter((cli) => showAll || showRest || isPrimary(settings, cli, probe)).map(
          (cli) => {
            const note = catalogNote(cli);
            const notDetected = probe.status === "ready" && !probe.available.has(cli.bin);
            const fields: Record<ModelRole, string> =
              cli.id === "opencode" ? OPENCODE_FIELD : SETTING_FIELD;
            const allowCustom = cli.id !== "opencode";
            return (
              <div
                key={cli.bin}
                className="settings-models-row"
                data-testid={`models-row-${cli.bin}`}
              >
                <div className="settings-models-name">
                  {cli.label}
                  {notDetected && <span className="settings-models-missing">not detected</span>}
                </div>
                {ROLES.map((role) =>
                  role === "small" && cli.id !== "claude-code" && cli.id !== "opencode" ? (
                    <div key={role} className="settings-models-cell settings-models-cell-empty">
                      <span className="settings-models-role" aria-hidden="true">
                        Small
                      </span>
                      <span className="settings-models-empty">
                        <span aria-hidden="true">—</span>
                        <span className="visually-hidden">
                          {cli.label} has no small-model setting
                        </span>
                      </span>
                    </div>
                  ) : (
                    <RoleCell
                      key={role}
                      label={ROLE_COPY[role].label}
                      desc={cardDesc(cli, role)}
                      ariaLabel={`${cli.label} ${role} model`}
                      value={storedModels(settings, cli)[fields[role]] ?? null}
                      options={optionsFor(cli, role)}
                      defaultLabel={defaultLabel(cli, role)}
                      // The Task tool takes only the aliases listed for it.
                      allowCustom={
                        allowCustom && !(cli.id === "claude-code" && role === "delegate")
                      }
                      onChange={(value) =>
                        updateSettings({ [settingsKey(cli)]: { [fields[role]]: value } })
                      }
                    />
                  ),
                )}
                <div className="settings-models-wide">
                  {note && <p className="settings-models-note">{note}</p>}
                  {/* Always mounted so a warning's arrival is announced. Empty
                    when there is nothing to say. Catalog notes stay outside
                    this region: they appear because a fetch finished, not
                    because the user changed a dropdown. */}
                  <div className="settings-models-status" role="status">
                    {reviewerModelWarning(cli.bin, installedRoles)}
                    {cli.id === "claude-code"
                      ? smallModelAliasWarning(settings.claudeCode.smallModel)
                      : null}
                  </div>
                </div>
                <RoundModelFields
                  agent={cli.bin}
                  agentLabel={cli.label}
                  options={optionsFor(cli, "implementer")}
                  allowCustom={allowCustom}
                />
              </div>
            );
          },
        )}
      </div>
      {hiddenCount > 0 && (
        <button
          type="button"
          className="settings-add-btn"
          aria-expanded={showRest}
          onClick={() => setShowRest((open) => !open)}
        >
          {moreLabel(hiddenCount, showRest)}
        </button>
      )}
    </div>
  );
}

function RoleCell({
  label,
  desc,
  ariaLabel,
  value,
  options,
  defaultLabel,
  allowCustom,
  onChange,
}: {
  label: string;
  desc: string | null;
  ariaLabel: string;
  value: string | null;
  options: ModelOption[];
  defaultLabel: string;
  allowCustom: boolean;
  onChange: (value: string | null) => void;
}) {
  return (
    <div className="settings-models-cell">
      <span className="settings-models-role" aria-hidden="true">
        {label}
      </span>
      {desc && <span className="settings-models-role-desc">{desc}</span>}
      <ModelSelect
        stretch
        ariaLabel={ariaLabel}
        value={value}
        options={options}
        defaultLabel={defaultLabel}
        allowCustom={allowCustom}
        onChange={onChange}
      />
    </div>
  );
}

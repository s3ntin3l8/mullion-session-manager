import { useEffect, useState } from "react";
import { useDashboardStore } from "../../store/index.js";
import { api, normalizeAgentId } from "../../api/index.js";
import { ModelSelect } from "../ModelPicker.js";
import type { ModelOption } from "../ModelPicker.js";
import { SettingsForm, SettingsGroup } from "../SettingsForm.js";
import { Dropdown, Row, Segmented } from "../../ui/primitives.js";
import {
  CLAUDE_MODELS,
  CLAUDE_SMALL_MODELS,
  CODEX_FALLBACK_MODELS,
  useCatalog,
  toModelOptions,
} from "../../models/modelCatalogs.js";
import { AGENT_CLIS } from "../../../../src/shared/agent-clis.js";
import {
  MODEL_TIERS,
  TIER_LABELS,
  usedTier,
  type ModelSteps,
  type ModelTier,
} from "../../../../src/shared/model-tiers.js";

// Names come from AGENT_CLIS, as on the Agents page (Antigravity, not "agy").
type Cli = (typeof AGENT_CLIS)[number];

const STEPS: Array<{
  step: keyof ModelSteps;
  label: string;
  desc: string;
  extra?: { value: "task" | "off"; label: string };
}> = [
  { step: "task", label: "Tasks", desc: "Workers, and the parts of a feature build." },
  { step: "orchestrator", label: "Feature build orchestrator", desc: "Every round of it." },
  { step: "review", label: "Reviews", desc: "CLI reviewers. Hermes keeps its own model." },
  {
    step: "repair",
    label: "Repair rounds",
    desc: "Red CI, conflict, rebase and PR comment.",
    extra: { value: "task", label: "As task" },
  },
  {
    step: "subagent",
    label: "Handing work to subagents",
    desc: "A worker is told only when this tier is below its own.",
    extra: { value: "off", label: "Off" },
  },
];

/**
 * Which model CLIs are actually on this host: the same `available` flag
 * Settings → Agents renders. Null while loading or after a failed probe:
 * neither means "not installed".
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
  // A narrow pane shows one CLI: it opens on the one Task Master's workers run on.
  const shown = picked ?? settings.taskMaster.providers[0];
  const shownBin = AGENT_CLIS.some(({ bin }) => bin === shown) ? shown : AGENT_CLIS[0].bin;
  const { tiers, steps } = settings.models;

  const optionsFor = (cli: Cli, tier: ModelTier): ModelOption[] => {
    if (cli.id === "claude-code") {
      // Low is also the small model, which takes only a full id.
      return tier === "low" ? [...CLAUDE_MODELS, ...CLAUDE_SMALL_MODELS] : CLAUDE_MODELS;
    }
    const { models } = catalogs[cli.id];
    if (cli.id === "codex" && models.length === 0) return CODEX_FALLBACK_MODELS;
    return toModelOptions(cli.id, models);
  };

  const catalogNote = (cli: Cli): string | null => {
    if (cli.id === "claude-code") {
      return "A full id such as claude-haiku-5-5 in Low also sets the small model; an alias does not.";
    }
    // An empty Codex list has a fallback.
    if (cli.id === "codex") return null;
    const { status, models } = catalogs[cli.id];
    if (cli.id === "opencode") {
      // An error is a genuine HTTP/network failure, NOT "opencode isn't
      // installed": the backend swallows exec failures (ENOENT included) and
      // returns [], so that case is the empty one below.
      if (status === "error") return "Couldn't load the model list. Try reopening Settings.";
      if (status === "ready" && models.length === 0) {
        return "No models found. Check that opencode is installed and has a provider configured.";
      }
      return "Pick from opencode's list — no custom id.";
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

  const emptyLabel = (cli: Cli, tier: ModelTier) =>
    tier === "medium"
      ? `${cli.label} default`
      : `Same as ${TIER_LABELS[usedTier({ ...tiers[cli.bin], [tier]: undefined }, tier) ?? "medium"]}`;

  // The whole map is sent; a missing cell is how one is emptied.
  const setCell = (bin: string, tier: ModelTier, model: string | null) => {
    const cells = { ...tiers[bin] };
    if (model) cells[tier] = model;
    else delete cells[tier];
    updateSettings({ models: { tiers: { ...tiers, [bin]: cells } } });
  };

  return (
    <SettingsForm>
      <p className="settings-models-intro">
        Each step of work has a tier, and each tier has a model per CLI. A new session uses Medium.
        A task's own choice wins, and so does its <code>Model:</code> line (worker only) or a
        launcher that passes <code>--model</code>.
      </p>
      <SettingsGroup title="Models" desc="An empty tier uses the next one towards Medium.">
        <div className="settings-tiers-picker">
          <Segmented
            ariaLabel="Agent CLI"
            value={shownBin}
            onChange={setPicked}
            options={AGENT_CLIS.map(({ bin, label }) => ({ value: bin, label }))}
          />
        </div>
        <div className="settings-tiers-head" aria-hidden="true">
          <span />
          {MODEL_TIERS.map((tier) => (
            <span key={tier}>{TIER_LABELS[tier]}</span>
          ))}
        </div>
        {AGENT_CLIS.map((cli) => (
          <div
            key={cli.id}
            role="group"
            aria-label={cli.label}
            className={`settings-tiers-row${cli.bin === shownBin ? " is-picked" : ""}`}
          >
            <div className="settings-tiers-cli">
              <strong>{cli.label}</strong>
              <span>
                {[
                  detected !== null && !detected.has(cli.bin) && "Not detected on this host.",
                  catalogNote(cli),
                ]
                  .filter(Boolean)
                  .join(" ")}
              </span>
            </div>
            {MODEL_TIERS.map((tier) => (
              <div key={tier} className="settings-tiers-cell">
                <span className="settings-tiers-tier" aria-hidden="true">
                  {TIER_LABELS[tier]}
                </span>
                <ModelSelect
                  ariaLabel={`${cli.label} ${TIER_LABELS[tier]} model`}
                  value={tiers[cli.bin]?.[tier] ?? null}
                  options={optionsFor(cli, tier)}
                  defaultLabel={emptyLabel(cli, tier)}
                  allowCustom={cli.id !== "opencode"}
                  onChange={(model) => setCell(cli.bin, tier, model)}
                  small
                  stretch
                />
              </div>
            ))}
          </div>
        ))}
      </SettingsGroup>
      <SettingsGroup title="Task Master" desc="The tier each step runs on.">
        {STEPS.map(({ step, label, desc, extra }) => {
          const options: Array<{ value: string; label: string }> = [
            ...(extra ? [extra] : []),
            ...MODEL_TIERS.map((tier) => ({ value: tier, label: TIER_LABELS[tier] })),
          ];
          const onChange = (value: string) =>
            updateSettings({ models: { steps: { [step]: value } } });
          return (
            <Row key={step} label={label} desc={desc}>
              {/* One of the two is shown, by the pane's width (settings.css). */}
              <div className="settings-step-wide">
                <Segmented
                  ariaLabel={label}
                  value={steps[step]}
                  onChange={onChange}
                  options={options}
                />
              </div>
              <div className="settings-step-narrow">
                <Dropdown
                  ariaLabel={label}
                  value={steps[step]}
                  onChange={onChange}
                  options={options}
                />
              </div>
            </Row>
          );
        })}
      </SettingsGroup>
    </SettingsForm>
  );
}

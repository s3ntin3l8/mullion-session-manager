// Settings → Task Master: the tier each step of a task runs on. Which model a
// tier is, each agent's own page says.
import { useDashboardStore } from "../../store/index.js";
import { Dropdown, Eyebrow, Row, SecondaryButton, Segmented } from "../../ui/primitives.js";
import { MODEL_TIERS, TIER_LABELS, type ModelSteps } from "../../../../src/shared/model-tiers.js";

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

export function TaskMasterSteps({ onOpenAgents }: { onOpenAgents: () => void }) {
  const { settings, updateSettings } = useDashboardStore();
  const { steps } = settings.models;
  return (
    <section className="settings-steps" aria-label="Tier per step">
      <Eyebrow
        title="Tier per step"
        desc={
          <>
            A task's own choice wins, and so does its <code>Model:</code> line (worker only) or a
            launcher that passes <code>--model</code>.
          </>
        }
      />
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
      <Row label="Model per tier" desc="Each agent's page names the model of a tier.">
        <SecondaryButton onClick={onOpenAgents}>Settings → Agents</SecondaryButton>
      </Row>
    </section>
  );
}

import { useState } from "react";
import { useDashboardStore } from "../../store/index.js";
import { commandModelCli, useModelOptions } from "../../models/modelCatalogs.js";
import { Dropdown, Eyebrow, Row } from "../../ui/primitives.js";
import { ModelSelect } from "../ModelPicker.js";
import { AGENT_OPTIONS } from "../agentOptions.js";
import {
  ROUND_MODEL_REASONS,
  sanitizeRoundModels,
  type RoundModelReason,
} from "../../../../src/shared/round-models.js";

const REASON_LABELS: Record<RoundModelReason, string> = {
  suggestions: "Suggestions round",
  ci: "CI fix round",
  conflict: "Merge conflict round",
  rebase: "Rebase round",
  "pr-comment": "PR comment round",
};

/** `taskMaster.roundModels`, edited one agent at a time. */
export function RoundModelRows() {
  const { settings, updateSettings } = useDashboardStore();
  const [agent, setAgent] = useState(settings.taskMaster.defaultAgent);
  const cli = commandModelCli(agent) ?? "claude-code";
  const { options, allowCustom } = useModelOptions(cli);
  const roundModels = settings.taskMaster.roundModels;

  const setModel = (reason: RoundModelReason, model: string | null) => {
    updateSettings({
      taskMaster: {
        // The whole map is sent; a blank value is how an entry is removed.
        roundModels: sanitizeRoundModels({
          ...roundModels,
          [reason]: { ...roundModels[reason], [agent]: model ?? "" },
        }),
      },
    });
  };

  return (
    <>
      <Eyebrow
        title="Models per round"
        desc="Run a follow-up round on a different model from the claim. A task's own model or Model: line still wins. Default keeps the usual model."
      />
      <Row label="Agent" desc="Which agent's round models the rows below edit.">
        <Dropdown
          ariaLabel="Round models agent"
          value={agent}
          onChange={setAgent}
          options={AGENT_OPTIONS}
        />
      </Row>
      {ROUND_MODEL_REASONS.map((reason) => (
        <Row key={reason} label={REASON_LABELS[reason]}>
          <ModelSelect
            // Remounts per agent, so a half-open Custom… field never carries over.
            key={agent}
            ariaLabel={`${REASON_LABELS[reason]} model`}
            value={roundModels[reason]?.[agent] ?? null}
            options={options}
            defaultLabel="Default"
            allowCustom={allowCustom}
            onChange={(model) => setModel(reason, model)}
          />
        </Row>
      ))}
    </>
  );
}

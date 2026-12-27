import { useDashboardStore } from "../../store/index.js";
import { ModelSelect } from "../ModelPicker.js";
import type { ModelOption } from "../ModelPicker.js";
import {
  countRoundModels,
  ROUND_MODEL_REASONS,
  sanitizeRoundModels,
  type RoundModelReason,
} from "../../../../src/shared/round-models.js";

const REASON_LABELS: Record<RoundModelReason, string> = {
  feature: "Feature build",
  suggestions: "Suggestions round",
  ci: "CI fix round",
  conflict: "Merge conflict round",
  rebase: "Rebase round",
  "pr-comment": "PR comment round",
};

/** One agent's entries in `taskMaster.roundModels`, on Settings → Models. */
export function RoundModelFields({
  agent,
  agentLabel,
  options,
  allowCustom,
}: {
  agent: string;
  agentLabel: string;
  options: ModelOption[];
  allowCustom: boolean;
}) {
  const { settings, updateSettings } = useDashboardStore();
  const roundModels = settings.taskMaster.roundModels;
  const count = countRoundModels(roundModels, agent);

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
    <details className="settings-models-rounds" data-testid={`models-rounds-${agent}`}>
      <summary>
        Task Master rounds · {count > 0 ? `${count} set` : "all same as implementer"}
      </summary>
      <div className="settings-models-rounds-grid">
        {ROUND_MODEL_REASONS.map((reason) => (
          <div key={reason} className="settings-models-cell">
            <span className="settings-models-round-label" aria-hidden="true">
              {REASON_LABELS[reason]}
            </span>
            <ModelSelect
              stretch
              ariaLabel={`${agentLabel} ${REASON_LABELS[reason]} model`}
              value={roundModels[reason]?.[agent] ?? null}
              options={options}
              defaultLabel="Same as implementer"
              allowCustom={allowCustom}
              onChange={(model) => setModel(reason, model)}
            />
          </div>
        ))}
      </div>
    </details>
  );
}

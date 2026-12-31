import { useState } from "react";
import { Dropdown } from "./ui/primitives.js";
import { ErrorText } from "./ui/ErrorText.js";
import { BotIcon } from "./ui/icons.js";
import { ModelSelect } from "./settings/ModelPicker.js";
import type { ModelOption } from "./settings/ModelPicker.js";
import { commandModelCli, useModelOptions } from "./models/modelCatalogs.js";
import type { ModelCli } from "./models/modelCatalogs.js";
import type { AppSettings, Task } from "./api/index.js";
import { taskModelLabel, tierOptions, type TaskModelRole } from "./models/defaultTaskModel.js";
import { tierOf } from "../../src/shared/model-tiers.js";

// Issue #2491 — the task detail panel's model controls, next to the Agent and
// Review agent dropdowns. The provider step exists only for opencode (its ids
// are `provider/model`); for every other CLI the agent IS the provider, so only
// the model dropdown shows. The first entry of each control is "Default
// (<resolved>)", which clears the task-level choice, then the four tiers, then
// the exact models.

function defaultLabel(resolved: string | null): string {
  return resolved ? `Default (${resolved})` : "Default";
}

const providerOf = (id: string | null): string | null =>
  id !== null && id.includes("/") ? id.slice(0, id.indexOf("/")) : null;

function ModelField({
  label,
  aria,
  cli,
  role,
  task,
  settings,
  value,
  onChange,
  sidebar,
}: {
  label: string;
  // Accessible name; stays unique when the visible label is shortened.
  aria: string;
  cli: ModelCli;
  role: TaskModelRole;
  task: Task;
  settings: AppSettings | null;
  value: string | null;
  onChange: (value: string | null) => void;
  sidebar: boolean;
}) {
  const catalog = useModelOptions(cli);
  // A pick of a provider with no model chosen yet has nowhere to live but here.
  const [pickedProvider, setPickedProvider] = useState<string | null>(null);
  const withProvider = cli === "opencode";
  const resolved = taskModelLabel(cli, role, task, settings);
  const tiers = tierOptions(cli, settings);
  const tier = tierOf(value);

  let options: ModelOption[] = [...tiers, ...catalog.options];
  let allowCustom = catalog.allowCustom;

  const provider = withProvider && !tier ? (providerOf(value) ?? pickedProvider) : null;
  if (withProvider) {
    options = catalog.options.filter((o) => providerOf(o.value) === provider);
    allowCustom = false;
  }
  const providers = withProvider
    ? Array.from(new Set(catalog.options.map((o) => providerOf(o.value)).filter((p) => p !== null)))
    : [];

  return (
    <div
      className={
        sidebar
          ? `sb-agent-fld${withProvider && provider !== null ? " sb-agent-fld-two" : ""}`
          : "task-detail-agent-select"
      }
    >
      {sidebar ? (
        <span className="sb-agent-lbl">{label}</span>
      ) : (
        <span className="task-detail-agent-label">
          <BotIcon size={12} /> {label}:
        </span>
      )}
      {withProvider && (
        <Dropdown
          small={sidebar}
          ariaLabel={`${aria} provider`}
          value={tier ?? provider ?? ""}
          onChange={(p) => {
            if (tierOf(p)) {
              setPickedProvider(null);
              onChange(p);
              return;
            }
            setPickedProvider(p === "" ? null : p);
            if (p === "" || providerOf(value) !== p) onChange(null);
          }}
          options={[
            { value: "", label: defaultLabel(resolved) },
            ...tiers,
            ...providers.map((p) => ({ value: p, label: p })),
          ]}
        />
      )}
      {(!withProvider || provider !== null) && (
        <ModelSelect
          ariaLabel={aria}
          value={value}
          options={options}
          defaultLabel={withProvider && value === null ? "Choose a model…" : defaultLabel(resolved)}
          allowCustom={allowCustom}
          onChange={onChange}
          small
          stretch={sidebar}
        />
      )}
    </div>
  );
}

export function TaskModelControls({
  task,
  workerAgent,
  reviewerAgent,
  settings,
  onUpdate,
  section,
  variant,
  workerWord = "Worker",
}: {
  task: Task;
  // The agent ids the worker and reviewer resolve to; reviewerAgent is null
  // when the review agent is hermes or none (Hermes picks its own model).
  workerAgent: string;
  reviewerAgent: string | null;
  settings: AppSettings | null;
  onUpdate: (patch: { model?: string | null; reviewerModel?: string | null }) => Promise<unknown>;
  // Render only one role's fields (the sidebar groups Worker and Reviewer).
  section?: "worker" | "reviewer";
  // "sidebar": label in the sb-kv column, controls stretched to the cell.
  variant?: "sidebar";
  // What the panel calls the worker, for the model field's accessible name.
  workerWord?: string;
}) {
  const sidebar = variant === "sidebar";
  const [error, setError] = useState<string | null>(null);
  const save = async (patch: Parameters<typeof onUpdate>[0]) => {
    setError(null);
    try {
      await onUpdate(patch);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the model");
    }
  };
  const workerCli = section === "reviewer" ? null : commandModelCli(workerAgent);
  const reviewerCli =
    reviewerAgent === null || section === "worker" ? null : commandModelCli(reviewerAgent);
  if (workerCli === null && reviewerCli === null) return null;
  // `key` remounts a field when its CLI changes, dropping a stale provider pick.
  return (
    <>
      {workerCli !== null && (
        <ModelField
          key={`model-${workerCli}`}
          label="Model"
          aria={`${workerWord} model`}
          cli={workerCli}
          role="worker"
          task={task}
          settings={settings}
          value={task.modelOverride ?? null}
          onChange={(v) => save({ model: v })}
          sidebar={sidebar}
        />
      )}
      {reviewerCli !== null && (
        <ModelField
          key={`reviewer-${reviewerCli}`}
          label={sidebar ? "Model" : "Reviewer model"}
          aria="Reviewer model"
          cli={reviewerCli}
          role="reviewer"
          task={task}
          settings={settings}
          value={task.reviewerModel ?? null}
          onChange={(v) => save({ reviewerModel: v })}
          sidebar={sidebar}
        />
      )}
      {error && <ErrorText>{error}</ErrorText>}
    </>
  );
}

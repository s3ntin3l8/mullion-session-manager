import {
  DEFAULT_MODEL_SETTINGS,
  directiveChoices,
  resolveStepModel,
  type ModelRole,
} from "../../../src/shared/model-tiers.js";
import type { AppSettings, Task } from "../api/index.js";
import type { ModelCli } from "./modelCatalogs.js";

/** What "Default" resolves to once the task-level choice is cleared. */
export function defaultTaskModel(
  cli: ModelCli,
  role: ModelRole,
  task: Pick<Task, "body" | "featureMode">,
  settings: AppSettings | null,
): string | null {
  const step = task.featureMode ? "orchestrator" : "task";
  return resolveStepModel(
    settings?.models ?? { ...DEFAULT_MODEL_SETTINGS, tiers: {} },
    cli,
    role === "small" ? "background" : role === "reviewer" ? "review" : step,
    directiveChoices(task.body, role),
  );
}

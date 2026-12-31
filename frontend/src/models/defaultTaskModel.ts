import {
  DEFAULT_MODEL_SETTINGS,
  MODEL_TIERS,
  modelLabel,
  modelLineChoice,
} from "../../../src/shared/model-tiers.js";
import type { AppSettings, Task } from "../api/index.js";
import type { ModelCli } from "./modelCatalogs.js";

export type TaskModelRole = "worker" | "reviewer";

const modelSettings = (settings: AppSettings | null) =>
  settings?.models ?? { ...DEFAULT_MODEL_SETTINGS, tiers: {} };

/**
 * "High · opus" (or the exact name) for a task's role: its own choice `own`,
 * else what "Default" resolves to. `ran` is the model a session was seen on.
 */
export function taskModelLabel(
  cli: ModelCli,
  role: TaskModelRole,
  task: Pick<Task, "body" | "featureMode">,
  settings: AppSettings | null,
  own: string | null = null,
  ran?: string,
): string | null {
  const step = task.featureMode ? "orchestrator" : "task";
  return modelLabel(
    modelSettings(settings),
    cli,
    role === "reviewer" ? "review" : step,
    [["", own], ...(role === "worker" ? [modelLineChoice(task.body)] : [])],
    ran,
  );
}

/** The four tiers as picker entries, each with the model it means for `cli`. */
export function tierOptions(cli: ModelCli, settings: AppSettings | null) {
  return MODEL_TIERS.map((tier) => ({
    value: tier,
    label: modelLabel(modelSettings(settings), cli, "medium", [["", tier]])!,
  }));
}

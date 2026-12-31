import type { FastifyInstance } from "fastify";
import { getStoredSettings } from "./settings.js";
import { modelCliOf, resolveWorkerModel, type WorkerRoundReason } from "./task-model-resolve.js";
import { cliBin, MODEL_TIERS, resolveStepModel } from "../shared/model-tiers.js";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The model a Task Master worker is told to hand parts to, or `null` for no
 * delegation text: only when the subagent tier is below the worker's tier and
 * names another model. A worker model in no cell, or the CLI's own default
 * (which Mullion cannot see), is told.
 *
 * The worker model is resolved the SAME way the spawn resolves `--model`, not
 * read from `tasks.model`, because the first prompt is built before that column
 * is written.
 */
export function resolveWorkerDelegation(
  app: FastifyInstance,
  command: string | null | undefined,
  task: { modelOverride?: string | null; body: string | null; featureMode?: boolean | null },
  reason?: WorkerRoundReason | null,
): string | null {
  const cli = command ? modelCliOf(command) : null;
  if (!command || cli === null) return null;
  const { models } = getStoredSettings(app.db);
  const tier = models.steps.subagent;
  const delegate = resolveStepModel(models, cli, "subagent");
  if (tier === "off" || delegate === null) return null;
  const worker = resolveWorkerModel(app, command, task, reason);
  if (worker === null) return delegate;
  if (same(worker, delegate)) return null;
  const cells = models.tiers[cliBin(cli)] ?? {};
  // The highest tier that holds the worker's model.
  const workerTier = MODEL_TIERS.find((t) => cells[t] && same(cells[t], worker));
  return !workerTier || MODEL_TIERS.indexOf(tier) > MODEL_TIERS.indexOf(workerTier)
    ? delegate
    : null;
}

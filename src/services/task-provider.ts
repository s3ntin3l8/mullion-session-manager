// #4952 — which provider one start of a task runs on. With fallback off it is
// always the task's own (resolveAgentCommand). The choice holds for this start
// only: nothing here writes the task's `agent`.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import { tierOf, type ModelSettings, type ModelTier } from "../shared/model-tiers.js";
import {
  parseProviderSwitch,
  type ProviderChange,
  type ProviderSwitch,
} from "../shared/provider-switch.js";
import { insertSessionEvents } from "./event-history.js";
import { commandRequiredBin } from "./hook-adapters/index.js";
import { summarizeHostClis } from "./host-agents.js";
import { getStoredSettings } from "./settings.js";
import {
  commandSupportsSeed,
  issueDirectiveNames,
  resolveAgentCommand,
  workerAgentPinned,
} from "./task-agent-resolve.js";
import { workerChoices, workerStep, type WorkerRoundReason } from "./task-model-resolve.js";
import { previewTaskPlacement } from "./task-placement-preview.js";
import { providerOut } from "./task-runway-hold.js";

type Task = typeof tasks.$inferSelect;
type Project = typeof projects.$inferSelect;

/** A provider out for no longer than this is waited for. */
const WAIT_FOR_RESET_MS = 60 * 60_000;

type ChoiceFields = Pick<Task, "agent" | "body" | "modelOverride" | "featureMode">;

/** False for what always waits for its own provider: a chosen CLI, an exact
 * model name and a feature build. False for everything with fallback off. */
export function mayChangeProvider(app: FastifyInstance, task: ChoiceFields): boolean {
  if (!getStoredSettings(app.db).taskMaster.providerFallback) return false;
  if (task.featureMode || workerAgentPinned(task.agent)) return false;
  if (workerAgentPinned(issueDirectiveNames(task.body).agent)) return false;
  const chosen = workerChoices(task.modelOverride, task.body).find(([, value]) => value)?.[1];
  return !chosen || tierOf(chosen) !== null;
}

/** The tier this start resolves: the task's own, else its step's. */
function startTier(models: ModelSettings, task: Task): ModelTier {
  const chosen = tierOf(
    workerChoices(task.modelOverride, task.body).find(([, value]) => value)?.[1],
  );
  if (chosen) return chosen;
  // A parked repair round keeps the repair step's tier.
  const reason = task.resumeSeedPrompt ? (task.resumeRoundReason as WorkerRoundReason) : null;
  const tier = models.steps[workerStep(false, reason)];
  return tier === "task" ? models.steps.task : tier;
}

/** Whether a host that can take the task has this CLI. */
function canRunOn(app: FastifyInstance, task: Task, project: Project, command: string): boolean {
  const preview = previewTaskPlacement(app, { ...task, agent: command }, project);
  // Full or overloaded hosts still count: the slot limits hold the start.
  if (preview.hostId === null) return preview.wouldWait === true;
  const { agents } = summarizeHostClis(app.hostAgentTracker?.get(preview.hostId)?.clis);
  return !agents || agents.includes(commandRequiredBin(command) ?? command);
}

/**
 * The command this start runs, and the change it makes from the task's own.
 * A provider that is out for more than an hour, or has no model for a Max or
 * High task, gives way to the first one in the list that is not out, has that
 * tier filled and is installed. Without one the task stays on its own.
 * `parked` names a limit that is not stored yet (a park being decided).
 */
export function chooseProvider(
  app: FastifyInstance,
  task: Task,
  project: Project,
  parked?: { command: string | null; resetAt: Date },
): { command: string; switched: ProviderChange | null } {
  const own = resolveAgentCommand(app, {
    taskAgent: task.agent,
    issueBody: task.body,
    projectDefaultAgent: project.defaultAgent,
  });
  const stay = { command: own, switched: null };
  if (!mayChangeProvider(app, task)) return stay;

  const { models, taskMaster } = getStoredSettings(app.db);
  const tier = startTier(models, task);
  const outOf = (command: string) =>
    parked?.command === command ? parked : providerOut(app, command, task);
  const out = outOf(own);
  const longOut =
    out !== null &&
    (out.resetAt === null || out.resetAt.getTime() - Date.now() > WAIT_FOR_RESET_MS);
  const lacksTier = (tier === "max" || tier === "high") && !models.tiers[own]?.[tier];
  if (!longOut && !lacksTier) return stay;

  const next = taskMaster.providers.find(
    (command) =>
      command !== own &&
      !!models.tiers[command]?.[tier] &&
      commandSupportsSeed(command) &&
      outOf(command) === null &&
      canRunOn(app, task, project, command),
  );
  if (next === undefined) return stay;
  return {
    command: next,
    switched: {
      from: own,
      to: next,
      cause: longOut ? "limit" : "tier",
      until: longOut ? (out.resetAt?.toISOString() ?? null) : null,
      tier,
    },
  };
}

/** Whether a task parked until `reset` could go on now on another provider. */
export function canContinueElsewhere(
  app: FastifyInstance,
  task: Task,
  project: Project,
  reset: Date,
): boolean {
  // The park sends it back to `ready` with its branch to resume.
  const row = {
    ...task,
    status: "ready" as const,
    sessionId: null,
    resumeQueued: task.branchName !== null,
  };
  if (task.agentCommand === null || !mayChangeProvider(app, task)) return false;
  const limit = { command: task.agentCommand, resetAt: reset };
  const { command } = chooseProvider(app, row, project, limit);
  return command !== limit.command && providerOut(app, command, task) === null;
}

/** The row's provider memory with its own park, which a start is about to
 * clear, added and passed limits dropped. Empty with fallback off. */
export function carryProviderLimit(
  app: FastifyInstance,
  row: Pick<Task, "providerSwitch" | "agentCommand" | "rateLimitUntil" | "lastRateLimitAt">,
  command?: string,
): { providerSwitch?: string; lastRateLimitAt?: null } {
  if (!getStoredSettings(app.db).taskMaster.providerFallback) return {};
  const { change, outs } = parseProviderSwitch(row.providerSwitch);
  if (row.agentCommand !== null && row.rateLimitUntil !== null) {
    outs[row.agentCommand] = {
      until: row.rateLimitUntil.toISOString(),
      since: row.lastRateLimitAt?.toISOString() ?? null,
    };
  }
  const live = Object.entries(outs).filter(([, limit]) => Date.parse(limit.until) > Date.now());
  const providerSwitch = JSON.stringify({ change, outs: Object.fromEntries(live) });
  // A move to another provider drops the old one's grace stamp, which would
  // send the new worker to review at its first commit.
  const moved = command !== undefined && command !== row.agentCommand;
  return moved ? { providerSwitch, lastRateLimitAt: null } : { providerSwitch };
}

/**
 * What a started worker writes to the row for this start's change, and the
 * entry on its timeline.
 */
export function recordProviderSwitch(
  app: FastifyInstance,
  taskId: number,
  sessionId: number,
  change: ProviderChange | null,
): { providerSwitch: string | null } {
  if (change !== null) {
    try {
      // A local session's timeline is live; another host's has only the stored row.
      const live = app.pty.get(String(sessionId));
      if (live) live.emitProviderSwitch({ ...change });
      else {
        insertSessionEvents(app.db, [
          { sessionId, seq: 0, kind: "provider_switch", ts: Date.now(), payload: { ...change } },
        ]);
      }
    } catch (err) {
      app.log.warn({ err, taskId, sessionId }, "task provider: could not record the change");
    }
  }
  const row = app.db
    .select({ providerSwitch: tasks.providerSwitch })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  const { outs } = parseProviderSwitch(row?.providerSwitch);
  const next: ProviderSwitch = { change, outs };
  const empty = change === null && Object.keys(outs).length === 0;
  return { providerSwitch: empty ? null : JSON.stringify(next) };
}

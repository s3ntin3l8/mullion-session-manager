// `hosts.settings`: what the UI sets per host, `local` included. One reader and
// one writer, which keeps the keys it is not asked to change. An absent key
// means "nothing stored yet". Also what a process uses for itself: the primary
// reads its own row, an agent host (no database) the values the primary sent it
// (agent-projects-roots.ts), and both fall back to the environment.

import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { hosts } from "../db/schema.js";
import type { HostSettings, HostSettingsState, HostValues } from "../shared/types.js";
import {
  protectedAgentDirs,
  readSavedHostSettings,
  saveHostSettings,
  validateProjectsRoots,
} from "./agent-projects-roots.js";
import { cleanEmulatorGpu } from "./device-defaults.js";
import { getHostRow, LOCAL_HOST_ID } from "./host-registry.js";
import { expandHome, parseProjectsRootsEnv } from "./project-config.js";
import type { AgentConfig, HostSettingsResults } from "./remote-host-client-types.js";

type WithDb = Pick<FastifyInstance, "db">;

export function readHostSettings(app: WithDb, hostId: string): HostSettings {
  try {
    return JSON.parse(getHostRow(app, hostId)?.settings ?? "{}") as HostSettings;
  } catch {
    return {};
  }
}

export function writeHostSettings(
  app: WithDb,
  hostId: string,
  change: Partial<HostSettings>,
): void {
  const settings = JSON.stringify({ ...readHostSettings(app, hostId), ...change });
  app.db.update(hosts).set({ settings }).where(eq(hosts.id, hostId)).run();
}

/** The values that apply to THIS process's host now (the browser switch: from
 * its next start), and where its roots come from. */
export function ownHostSettings(app: FastifyInstance): Required<HostValues> & {
  projectsRootsSource: "env" | "override";
  projectsRootsOverrideIgnored: boolean;
} {
  const { BROWSER_ENABLED, DEVICE_EMULATOR_GPU, PROJECTS_ROOTS, PROJECTS_ROOTS_LOCKED } =
    app.config;
  const stored = app.db ? readHostSettings(app, LOCAL_HOST_ID) : undefined;
  const saved = stored ? undefined : readSavedHostSettings(protectedAgentDirs(app));
  const override = PROJECTS_ROOTS_LOCKED ? null : saved?.roots;
  return {
    browserEnabled: (stored ?? saved)?.browserEnabled ?? BROWSER_ENABLED,
    emulatorGpu: (stored ?? saved)?.emulatorGpu ?? DEVICE_EMULATOR_GPU,
    projectsRoots:
      stored?.projectsRoots?.map(expandHome) ?? override ?? parseProjectsRootsEnv(PROJECTS_ROOTS),
    projectsRootsSource: override ? "override" : "env",
    // Saved, but kept from applying by the operator's lock or by validation.
    projectsRootsOverrideIgnored: !override && !!(saved?.roots || saved?.rootsRefused),
  };
}

/** Shorthand for callers that only need the list. */
export function effectiveProjectsRoots(app: FastifyInstance): string[] {
  return ownHostSettings(app).projectsRoots;
}

/**
 * Agent side: checks each value the primary sent on its own, saves the usable
 * ones and says what became of each. A list that is exactly this host's own
 * PROJECTS_ROOTS means "use your env value": it removes the saved list, so it
 * needs neither the check (the operator may use a folder it refuses) nor an
 * open lock (it only moves toward what the operator set).
 */
export function applyHostSettings(
  app: FastifyInstance,
  sent: { [K in keyof HostValues]: unknown },
): HostSettingsResults {
  const results: HostSettingsResults = {};
  const change: Parameters<typeof saveHostSettings>[0] = {};
  const refuse = (key: keyof HostValues, error: string) =>
    void (results[key] = { applied: false, error });
  if (typeof sent.browserEnabled === "boolean") change.browserEnabled = sent.browserEnabled;
  else if (sent.browserEnabled !== undefined) refuse("browserEnabled", "must be true or false");
  const emulatorGpu = cleanEmulatorGpu(sent.emulatorGpu);
  if (emulatorGpu) change.emulatorGpu = emulatorGpu;
  else if (sent.emulatorGpu !== undefined) refuse("emulatorGpu", "is not one graphics mode");
  if (sent.projectsRoots !== undefined) {
    const checked = validateProjectsRoots(sent.projectsRoots, {
      protectedDirs: protectedAgentDirs(app),
    });
    if (isDeepStrictEqual(sent.projectsRoots, parseProjectsRootsEnv(app.config.PROJECTS_ROOTS))) {
      change.roots = null;
    } else if (app.config.PROJECTS_ROOTS_LOCKED) {
      refuse(
        "projectsRoots",
        "this host's project roots are pinned by its operator (PROJECTS_ROOTS_LOCKED) and cannot be changed from the primary",
      );
    } else if (checked.ok) change.roots = checked.roots;
    else refuse("projectsRoots", checked.error);
  }
  const before = effectiveProjectsRoots(app);
  if (Object.keys(change).length > 0) saveHostSettings(change);
  if (change.browserEnabled !== undefined) results.browserEnabled = { applied: true };
  if (change.emulatorGpu !== undefined) results.emulatorGpu = { applied: true };
  if (change.roots !== undefined) {
    results.projectsRoots = { applied: true };
    const roots = effectiveProjectsRoots(app);
    if (!isDeepStrictEqual(before, roots)) {
      app.log.warn({ roots }, "project roots: changed by the primary");
    }
  }
  return results;
}

/** The three values a host reports, as far as the primary may take them over.
 * Roots that are locked, or that stand in for a saved list the host cannot use
 * right now, are left out. */
export function reportedValues(config: AgentConfig): HostValues {
  const { browserEnabledStored, projectsRoots } = config;
  const ownRoots = config.projectsRootsLocked !== false || config.projectsRootsOverrideIgnored;
  return {
    browserEnabled: typeof browserEnabledStored === "boolean" ? browserEnabledStored : undefined,
    emulatorGpu: cleanEmulatorGpu(config.emulatorGpu),
    projectsRoots:
      !ownRoots &&
      Array.isArray(projectsRoots) &&
      projectsRoots.every((root) => typeof root === "string")
        ? projectsRoots
        : undefined,
  };
}

/** One host's values for the UI: what is stored, else what the host last reported. */
export function hostSettingsState(app: FastifyInstance, hostId: string): HostSettingsState {
  const { browserEnabled, emulatorGpu, projectsRoots } = readHostSettings(app, hostId);
  if (hostId === LOCAL_HOST_ID) {
    const own = ownHostSettings(app);
    return {
      browserEnabled: own.browserEnabled,
      emulatorGpu: own.emulatorGpu,
      // As typed, "~" included.
      projectsRoots: projectsRoots ?? own.projectsRoots,
      projectsRootsLocked: false,
      needsUpdate: false,
      restartNeeded: own.browserEnabled !== app.browserEnabled,
      pending: false,
    };
  }
  const entry = app.hostAgentTracker?.get(hostId);
  const config = entry?.config;
  const has = config ? reportedValues(config) : {};
  const refused = entry?.settingsRefused ?? {};
  const locked = config?.projectsRootsLocked === true;
  const waits = (key: keyof HostValues, stored: unknown) =>
    stored !== undefined && !refused[key] && !isDeepStrictEqual(stored, has[key]);
  return {
    browserEnabled: browserEnabled ?? config?.browserEnabled ?? null,
    emulatorGpu: emulatorGpu ?? config?.emulatorGpu ?? null,
    projectsRoots: (locked ? undefined : projectsRoots) ?? config?.projectsRoots ?? null,
    projectsRootsLocked: locked,
    needsUpdate: !!entry?.protocol && !entry.protocol.operations.includes("host-settings"),
    restartNeeded:
      config?.browserEnabledStored !== undefined &&
      config.browserEnabledStored !== config.browserEnabled,
    pending:
      waits("browserEnabled", browserEnabled) ||
      waits("emulatorGpu", emulatorGpu) ||
      (!locked && waits("projectsRoots", projectsRoots)),
    refused,
  };
}

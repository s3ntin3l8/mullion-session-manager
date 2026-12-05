import { toolNodePath } from "../services/agent-exe.js";
import {
  agentStatusPath,
  isVersionString,
  readAgentStatusFile,
} from "../services/agent-status-file.js";
import {
  spawnSelfUpdateCore,
  type ApplyUpdateBody,
  type SpawnSelfUpdateResult,
  type UpdateLog,
} from "../services/update-apply.js";
import type { ReleaseByTagResult } from "../services/update-checker.js";
import { ExitCode, type ExitCodeValue } from "./exit-codes.js";
import type { InstallLayout } from "./layout.js";
import { primaryUpdateCheck, primaryUpdateFor, type LatestReleaseCheck } from "./status.js";

// Issue #2194 — `mullion-host update`: start the same self-update the dashboard
// does, through the same spawn path (spawnSelfUpdateCore), so the lock, the
// 409 "already in progress" and the phases are the routes' own. The target is
// what `status` reports: an agent follows its primary's version, a primary
// GitHub's latest release.

export interface UpdateDeps {
  checkLatest: LatestReleaseCheck;
  releaseByTag: (repo: string, version: string) => Promise<ReleaseByTagResult | null>;
  spawn?: (
    ctx: Parameters<typeof spawnSelfUpdateCore>[0],
    body: ApplyUpdateBody,
  ) => Promise<SpawnSelfUpdateResult>;
  log: UpdateLog;
}

export interface UpdateOutcome {
  exitCode: ExitCodeValue;
  version?: string;
  phase?: string;
  error?: string;
}

async function resolveTarget(
  layout: InstallLayout,
  deps: UpdateDeps,
): Promise<{ body: ApplyUpdateBody } | { exitCode: ExitCodeValue; error: string }> {
  const repo = layout.env.MULLION_UPDATE_REPO?.trim() || "s3ntin3l8/mullion-session-manager";
  if (layout.role === "agent") {
    const recorded = readAgentStatusFile(agentStatusPath(layout.sessionsDir))?.primaryVersion;
    const target = isVersionString(recorded) ? recorded : null;
    if (!target) {
      return {
        exitCode: ExitCode.NoUpdateTarget,
        error: "the primary's version is not known yet (the agent has not connected to it)",
      };
    }
    if (target === layout.version) {
      return {
        exitCode: ExitCode.NoUpdateTarget,
        error: `already on the primary's version (${target})`,
      };
    }
    let release: ReleaseByTagResult | null;
    try {
      release = await deps.releaseByTag(repo, target);
    } catch (err) {
      return {
        exitCode: ExitCode.ReleaseLookupFailed,
        error: `could not resolve the primary's release: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!release?.assetUrl || !release.checksumUrl) {
      return {
        exitCode: ExitCode.ReleaseLookupFailed,
        error: `the primary's release ${target} has no downloadable asset`,
      };
    }
    return {
      body: { version: target, assetUrl: release.assetUrl, checksumUrl: release.checksumUrl },
    };
  }

  // A primary: GitHub's latest, fetched fresh (the user asked for it now).
  const result = await primaryUpdateCheck(layout, deps.checkLatest, {
    force: true,
    budgetMs: 15_000,
  });
  if (!result) {
    return {
      exitCode: ExitCode.ReleaseLookupFailed,
      error: "could not check for the latest release",
    };
  }
  if (!primaryUpdateFor(result, layout.version).available || !result.latestVersion) {
    return { exitCode: ExitCode.NoUpdateTarget, error: "already on the latest release" };
  }
  if (!result.assetUrl || !result.checksumUrl) {
    return {
      exitCode: ExitCode.ReleaseLookupFailed,
      error: `release ${result.latestVersion} has no downloadable asset yet`,
    };
  }
  return {
    body: {
      version: result.latestVersion,
      assetUrl: result.assetUrl,
      checksumUrl: result.checksumUrl,
    },
  };
}

export async function runUpdate(layout: InstallLayout, deps: UpdateDeps): Promise<UpdateOutcome> {
  const target = await resolveTarget(layout, deps);
  if ("exitCode" in target) return target;
  const result = await (deps.spawn ?? spawnSelfUpdateCore)(
    {
      mullionHome: layout.home,
      // The CLI is not the service: its own cgroup or environment says nothing
      // about which unit to restart, so the install's recorded service is used.
      resolveServiceUnit: () => layout.service,
      log: deps.log,
      // The daemon runs with the install's .env in its environment; the CLI
      // does not, so it is merged in (on Windows it names Git Bash).
      env: { ...process.env, ...layout.env },
      // The install's own node, as the route would hand over (on Windows the
      // plain node behind mullion-agent.exe, never the branded copy).
      ...(layout.installJson?.node ? { nodePath: toolNodePath(layout.installJson.node) } : {}),
    },
    target.body,
  );
  if (result.ok) {
    return { exitCode: ExitCode.Ok, version: result.body.version, phase: result.body.phase };
  }
  return {
    exitCode: result.status === 409 ? ExitCode.UpdateInProgress : ExitCode.UpdateFailed,
    version: target.body.version,
    error: result.message,
  };
}
